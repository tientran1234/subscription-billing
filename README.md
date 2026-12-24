# subscription-billing

[![CI](https://github.com/tientran1234/subscription-billing/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tientran1234/subscription-billing/actions/workflows/ci.yml)

A small SaaS billing slice, built to be correct where billing usually goes wrong:
duplicate webhooks, webhooks that arrive out of order, and access that outlives
the subscription that paid for it.

Stripe subscription checkout → signed webhook → idempotent event log →
forward-only state machine → entitlements derived on read. Next.js App Router,
Postgres via Prisma, English and Vietnamese, dollars and dong.

## Why it exists

Most billing bugs are not payment bugs. They are concurrency and
source-of-truth bugs:

- Stripe delivers the same event more than once, on purpose. Processing it twice
  double-activates, double-credits, or double-emails.
- Events do not arrive in the order they happened. A cancellation can land
  before the activation it followed.
- Entitlements copied onto a user row go stale the moment one webhook is missed,
  and a cancelled customer keeps paid features until a human notices.

Each of those has a specific answer below, and a test that fails if the answer
is removed.

## Design decisions

**The provider is an adapter, not the architecture.**
`src/domain/billing-event.ts` defines `IBillingProvider` and neutral DTOs.
`src/providers/stripe.ts` is the only file allowed to import `stripe`. Business
logic switches on our own event types, never on Stripe's. Adding Paddle or PayOS
means writing one adapter and changing nothing else — and
`tests/provider-conformance.test.ts` runs the same contract against every
provider, so that claim is checked rather than asserted.

**Idempotency is a primary key, not an `if`.**
`applyEvent` inserts the provider's event id into `WebhookEvent` before doing any
work. A replay loses on the primary key and returns `duplicate`. No read-then-act
window for a second delivery to slip through.

**Status transitions are enforced by Postgres, not by Node.**
`src/domain/subscription.ts` declares the legal transitions; the update runs as
`UPDATE ... WHERE id = ? AND status IN (legal predecessors)` and the affected-row
count says whether we won. Two deliveries racing produce one winner and one
no-op. `ACTIVE → ACTIVE` is not legal, which is what makes a replayed activation
harmless at the database level too.

**Entitlements are derived, never stored.**
`entitlementsFor(planKey, status)` is a pure function of the subscription. There
is no second copy to go stale, so a cancelled tenant drops to Free on the very
next request. `PAST_DUE` deliberately keeps paid access: a failed renewal is a
dunning problem, not a reason to lock someone out mid-month.

**The webhook route reads raw bytes.**
`await request.text()`, never `request.json()`. Stripe signs the exact bytes it
sent; re-serializing them breaks every signature.

**Once the signature verifies, the route answers 200.**
Every outcome — duplicate, ignored, out of order — is final. A non-2xx would make
Stripe retry something that will never succeed.

**Usage is incremented in the database.**
`UPDATE ... SET used = used + 1 RETURNING used`, so two concurrent requests
cannot both read 49 and both write 50.

**A call that produced no message is given its unit back.**
The counter has to be incremented before the model is asked, because the quota
and the spend cap are decided from it and a figure read before its own
increment is one two concurrent calls can both pass. So the unit is counted on
the way in and given back on the way out when nothing came of the call: a
refusal, a reply with no text in it, a provider that could not be reached, a
credential this deployment never set. `src/domain/assistant.ts` holds that rule
as one predicate rather than a branch per outcome, because the counter is what
the overage job bills the month from and the question it answers is single — was
a message produced? The decrement is conditional on the row holding the units,
so a month that counted nothing loses the `where` instead of counting backwards:
a negative counter would discount an invoice rather than leave one message off
it. A decline costs us the tokens the model spent declining, which is the right
way round — the alternative is a line on a bill the customer cannot reconcile
against anything they were ever shown. The key's own quota is left where it is:
it limits how often one of the customer's keys may be used and costs nothing,
and what is given back here is money.

**Cancelling happens at Stripe, not here.**
The account page hands the customer a link into Stripe's billing portal, where
they cancel, resume or update a card; the change comes back as a webhook like
any other. An in-app cancel would be a second writer of `status`, racing the
webhook reporting the very same change — and nothing sensible happens when the
two disagree. So `IBillingProvider` has no method that cancels or resumes one,
and the conformance suite pins each adapter's method surface so one cannot be
added by accident. The portal link is minted per click, because Stripe's is
single-use and expires in minutes. The customer id it opens for is resolved
from the caller's own tenant, never read off the request.

**An invoice is Stripe's document, not a row here.**
The account page lists what this workspace has been invoiced, read off the
gateway as the page loads and copied into nothing. An invoice carries the tax
Stripe worked out, the card it charged and the PDF a customer's accountant will
ask for, and it keeps changing after it is raised — a payment retried, an amount
written off, a credit note against it — so a copy here would be a second answer
to what somebody was charged, stale from the moment it was written and
disagreeing with the document the customer can already open. The links are
rendered with the page, which is the one way this differs from the portal link
beside it: a portal session is single-use and dead in minutes, while a hosted
invoice and its PDF live on the invoice itself. What is left to decide is which
invoices are history, and a draft is not one — it is the invoice the gateway is
still assembling for a period nobody has been billed for, its total can still
move, it carries no number and there is no document behind it to open, so
showing one tells a customer they were charged an amount nobody has asked them
for. `void` and `uncollectible` do show: an invoice that was cancelled or
written off is still part of what happened on the account, and leaving it out
would make a month simply disappear. The rule runs after the read rather than
being asked of the gateway, because Stripe's list takes exactly one status and
half a rule in an adapter is a rule the next adapter gets wrong; it costs at
most one row of the window, since one draft is assembled per subscription at a
time. The customer it reads for is the one the portal opens for, through the
same lookup — a page listing one customer's invoices beside a button opening
another's would be two answers to a question that may only have one — and a
gateway that cannot be reached says so, because "no invoices" is also exactly
what a customer holding twelve of them would then be shown.

The twelve are a window rather than the list, and the archive pages both ways
around them through the gateway's own cursors — the keyset the transaction lists
use names a row by `(createdAt, id)` in a table this app has, and an invoice is
in no table here, so an archive can only be paged from a position its owner
recognises. Each cursor is a row the gateway listed and not a row shown: the
draft dropped above is still a position in that sequence, so continuing from the
newest invoice drawn would hand the draft back at the head of every window after
it, and ending before it would ask for a window the draft rule then empties. One
rides in the url at a time and is passed through rather than parsed, because
nothing here can tell a position Stripe would accept from one it would not — so
an id it refuses reads as a list that could not be read, which is the honest
answer for a hand-edited url and better than starting again from the newest
invoices under a link that said "older".

Going back up is what keeps paging down cheap: a reader who clicks past the
month they wanted steps back one window instead of returning to the newest and
walking the archive down again. It costs one id in the url and no record of
where they have been, because the window in front is named by a position the
same way the window behind is. What Stripe will not say is whether a backward
window is the top of the archive — `has_more` looks the way the list is being
read — so that read asks for one row more than it will show, and whether the
extra row arrives is the answer. An adapter that guessed would offer a link in
front of the newest invoices, and the window behind it is empty.

A failed renewal is the one row on that page anybody is in a hurry about, so it
carries the attempt Stripe has planned at it. The mail sent on entering
`PAST_DUE` cannot hold that answer — by the time it is read the date has moved,
and it was never ours to state: Stripe's retry settings decide when the card is
tried again, and Stripe clears the figure once it has stopped trying. So the
date is read off the invoice along with everything else on it and drawn beside
what is owed, and an invoice still owed with no date says no attempt is planned
rather than staying blank, because that row is the one now left to the customer
to pay. Only an owed invoice carries one at all: a gateway may leave the attempt
it last planned on an invoice since paid or written off, and repeating it there
would promise a charge that is never coming, beside a status saying the invoice
is settled. A column rather than a line under the heading, because the date
belongs to an invoice and not to the list — a sentence about the month still
owed would be true only on the window that month falls in and silent on every
other — and the cell is empty on a settled row rather than dashed, since a mark
on eleven paid months would be eleven answers to a question one row is asking.

**A trial is the plan, on a status of its own.**
`trialDays` on a plan is what a checkout asks the gateway for, read off
`PLANS` rather than accepted from the route, so nobody can ask for a longer
trial than we sell. It comes back as `TRIALING`, which is a status and not an
early `ACTIVE`, because the state machine has to be able to tell a trial that
lapsed from a renewal that failed — and because `ACTIVE → TRIALING` is then not
legal, so a late or replayed trial-start delivery cannot hand a paying customer
a second free month. Entitlements during the trial are the plan's own: a trial
exists so the customer can judge what they would be buying, and spent on Free it
would judge a product nobody is selling them. Reading the trial back is the
awkward half, because a completed checkout on a trialling plan has taken no
money and Stripe's session object carries no trial field to say why — so
`createCheckout` writes the trial into the session metadata and normalization
reads it there, the route `planKey` already takes. Without that the session
would activate the subscription in the same instant the trial began, and the
first real invoice would arrive as a renewal of a month nobody was charged for.
The trial ending is handled like every other delivery and moves nothing: the id
is claimed, the event is recorded under its own type rather than as `unknown`,
and that is all, because which outcome follows — an invoice paid or one refused
— is the gateway's to report in its own event rather than ours to guess. Nothing
is mailed about it either; the mail that matters is the failed payment after it,
which the dunning hooks already send. A trial cannot change plan, for the reason
`PAST_DUE` cannot: there is no invoice being billed to prorate against.

**A seat is a quantity, and the ones in use are a floor.**
`seats` on a checkout is the `quantity` on the provider's price, and it is
recorded on the subscription because that is what was bought. It comes back the
way `planKey` does — off the metadata the paid invoice snapshots, and
deliberately not off its line items, because a proration invoice has several
lines in no promised order and the quantity on the first of them may be the one
being credited rather than the one being charged. A seat change is therefore
evidence that money was taken, which keeps `applyEvent` the only writer of what
a tenant has. Entitlements derive the count like they derive the plan, so a
cancelled workspace falls back to the one seat its owner holds; features and
quotas stay the workspace's, because buying a seat buys a person access and not
another month's worth of messages. The floor is the part a gateway will not do
for you: dropping below the seats in use pays for itself by taking somebody's
access away, and nothing in the credit note says whose. So the count in use —
the workspace's own memberships plus the invites holding a seat for somebody,
rather than assumed to be one — is refused before anything is quoted, at
checkout as much as on a change, and whoever is leaving is removed first. A plan move that names no seats keeps the
ones already paid for: defaulting to one there would take four seats off a
workspace mid-upgrade and bill them a proration for it. The picker folds the
eligibility rule over the number in the field rather than over a set rendered
with the page, because which plans may be moved to depends on the count being
asked for — and confirming sends the count that was quoted rather than the one
in the field, so the price on the screen is the price for those seats.

**An invite holds a seat, and is addressed rather than bearer.**
A workspace adds a second person by naming an address. There is no token in the
invite and none in the mail: sign-in here is a magic link, so the mailbox is
already the credential, and a token would be a second and weaker one for the
same thing — one that still works after the mail is forwarded, handing a seat to
somebody the workspace never named. So the invited address signs in the way
everybody else does, and an open row in its name is what turns that sign-in into
a membership. That also means there is no invite page and no accept route to get
wrong; `createUser` takes the invite instead of provisioning a personal tenant,
because a second membership alongside would make that session ambiguous from its
first request, and `signIn` runs the same claim for an address that already had
an account when it was invited. Both are idempotent: the conditional `UPDATE` on
the invite row is what decides, and it carries the membership in the same
transaction, so a crash between them cannot leave an accepted invite with nobody
in the workspace. An open invite holds the seat it was sent for, which is what
keeps the floor above and the ceiling here reading one figure — without it,
three invites against one free seat are all sent, all accepted, and the
workspace ends up holding people it has not paid for. The seat comes back on
exactly three events: the invite is accepted and the membership takes it
instead, it is withdrawn, or it expires a fortnight out — read against the clock
rather than swept, so a seat offered to an address that never answers comes back
with nobody having to remember it. A failed send takes the row back, which is
where this departs from the dunning notice it otherwise copies: there the claim
only stops a second copy going out, while here the row *is* the seat, and an
invite nobody received would hold one on behalf of a person who never heard
about it. Removing a member frees their seat without repricing it — the seat is
paid for until somebody says otherwise — and the last member cannot be removed,
because the subscription outlives the memberships and a workspace with nobody in
it goes on being billed with no one able to sign in and cancel it.

**An admin changes the workspace, a member reads it, and there is nothing
between them.** Every change a workspace can have done to it — the plan, the
seats, the cap, the language it is written to in, a machine credential, who else
is here — is enough to cost the people sharing the bill money or access, so a
third role would be a promise that one of those is the safe one to hand out.
That makes the rule one predicate over the role rather than a matrix of roles
against actions, whose every row would read the same and whose first row to stop
matching would be the one nobody noticed. Reading is in neither: the roster, the
invoices and the usage are the bill a member is already sharing. A route that
changes something declares it where the handler is exported, so the gate is a
word beside the verb and a route that forgets one is a read.

Two asymmetries are worth the lines they cost. Leaving is not an administrative
act — somebody invited into a workspace they no longer work with should not have
to ask the people still in it to let them out — so a member may remove
themselves while only an admin may remove anybody else. And the last admin can
be neither removed nor demoted: a workspace of members can still be signed in to
and read, and still cannot be cancelled, repriced or re-staffed by anybody in
it, which is the last-member wreck one step in. Whoever is leaving hands the role
over first.

Setting a role is the one membership write that is not a scoped `UPDATE` whose
affected-row count is the answer, because what makes a demotion safe is a fact
about the *other* rows — that one of them is still an admin — and no `WHERE`
clause on the row being changed can see it. Two admins demoting each other would
each read an admin beside them and leave none, so the read and the write go in a
serialisable transaction, with one retry for the conflict Postgres raises
instead of queueing. An invite carries the role its seat will arrive with, so
what was offered is what lands; it defaults to `member`, while the membership
column defaults to `admin` for the rows that predate it, whose people could
already do everything. Both are read back through a narrowing function, so a
value this build does not recognise is the role that may change nothing.

Every role handed out is written down: whom to, by whom, and when. A role is a
column and setting it overwrites the one before, so without a row of its own a
workspace could say who may do what today and not when somebody became an admin
or who made them one — the question asked after the change nobody meant to make.
The grant goes in the same transaction as the membership it describes, by the
invite path and the role-change path alike, so there is no window in which
somebody holds a role nobody is recorded as giving them and a refused demotion
leaves nothing behind. The actor comes off the session rather than the body, like
the tenant, because a row whose grantor the caller could name is worth nothing.
A write that leaves the role as it was records nothing, which is what makes the
date beside a role the date it was given rather than the date it was last
confirmed — the sole admin pressing "make admin" on their own row is a no-op the
rule above deliberately allows. The rows have no relation to `User` and are not
keyed by the membership: a workspace asking who made somebody an admin is
usually asking about somebody who has since left. They are listed on the
transactions page beside the replay audit, which is where this workspace's own
ledger is read; nothing checks them, and nothing may — a permission that read the
past rather than the column would be a second answer to who may act now.

**A setting a workspace moves on itself leaves a row behind too.** The ceiling
on the add-on, the line below it a warning goes out at and the language the
notices are composed in are the three settings a customer sets here, and each
was a column that overwrote the one before: a workspace could read what its cap
is today and not who dropped it under a month of usage, which is the question
asked after the change nobody meant to make. Each setter takes the account off
the session and writes the change in the transaction that moves the column, so
no row can name a value the column never took and no move can go unrecorded. A
save that left the setting as it was records nothing, which is what keeps the
date beside a figure the date it was set rather than the date somebody last
opened the page and pressed save — the account page posts whatever is in the
box, so those arrive in the ordinary course of things. What a setting became is
kept as text, because the value is only ever read back to be shown: the column
is what decides anything, and a history consulted instead would be a second
answer to what a workspace agreed to be billed. Null is a value among them
rather than a blank — the cap lifted, the line put back to its default — and
the rows are listed on the transactions page beside the role grants, with the
setting named as it was written whenever this build has no heading for it,
because a row under the wrong setting is worse than an unfamiliar name.

**A price is per currency, and the currency is chosen once.**
A plan carries an amount per currency rather than one converted at read time:
a rate that moves would reprice the catalogue between the page a customer read
and the invoice they are sent, and a price list is a round number somebody
chose rather than today's arithmetic. The locale picks which one a page quotes,
because a Vietnamese price list in dollars is one nobody can act on, and the
checkout sends the currency it quoted — refused if no plan is priced in it,
before a row is written and before a session is opened, the same shape the seat
floor is refused in. What was bought is recorded on the subscription, and unlike
the plan and the seats it never moves again: the gateway fixes a subscription's
currency when it creates it and will not reprice a live one into another, so a
plan change reads the currency off our own row and accepts none from the
caller. For the same reason no event carries one — there is nothing for a
webhook to move, and a second writer of something already settled is how two
copies come to disagree. It stays one price id per plan, because a Stripe Price
carries an amount per currency of its own (`currency_options`); a price id per
plan per currency would be this table again, in an environment file, free to
drift from it. The division into major units is the half that goes wrong
quietly: the dong has no subdivision, so its minor unit is the dong, and the
hundred every other amount here needs would quote a Vietnamese customer a price
a hundred times too small. It is written once, in `src/domain/currency.ts`, and
the pricing page and the proration quote both go through it.

**A quota is a ceiling or a threshold, and a month is reported once.**
Which of the two it is belongs to the plan. Free stops at its fifty messages
because there is no subscription for a usage record to attach to; a plan that
sells the metered add-on bills what is used past its allowance instead of
refusing the call. Only the units past the quota are ever reported — the plan
has already paid for everything up to it, so sending the raw counter would
charge twice for the messages it includes. Whether a call may go past is read
off the entitlement rather than the row underneath it, so the instant a
workspace stops being billed for exceeding its quota is the instant it stops
being let past: a trial is deliberately not a status that bills, because it
takes no money and one that ends with an invoice for the messages it was spent
judging the product on is not a trial, while `PAST_DUE` is one, for the same
reason it keeps paid access. The add-on is bought at checkout as a second,
metered item beside the plan's own — with no quantity on it, because what it
charges for is the usage reported against it — and it is recorded on the
subscription, since one opened before the add-on was sold has no meter to
report to and must not be let past its quota afterwards. Two items in no
promised order is also why the plan change finds the licensed one by its price
rather than taking whichever the gateway lists first: repricing the meter would
bill a customer for a plan they never chose, and a usage record against the
licensed item is refused outright.

**The overage job is idempotent per period, not per run.**
The figure is a month's, and the month has to be over: a report is claimed once
per period, so one raised while the month was still running would spend that
claim on a partial figure and bill none of the rest. The claim is the guarantee
rather than the scheduler — `UsageReport` is keyed by (subscription, period),
written before the report and released if the gateway refuses it, the same
shape a dunning notice is claimed in — so a cron that fires twice, a retry
after a crash and a run by hand all bill the month once. A closed month's
counter cannot move again, which is what makes that figure worth claiming: the
number a second run computes is the number the first one sent. The job reports
a workspace's newest subscription and no other, because the counter belongs to
the workspace rather than to one of its subscription rows, and a job that
walked the rows would bill a workspace that cancelled and subscribed again once
per row. What reaches the gateway adds to its period rather than setting it: a
billing cycle is not a UTC month, two of ours can fall inside one of theirs,
and a write that set the figure would overwrite the first with the second. It
carries the period in an idempotency key of its own as the second line of
defence, and no timestamp at all — a usage record has to be dated inside the
subscription's current billing period, and the month being reported has by
definition closed.

**A spend cap is the customer's ceiling, in units, clamped where the money is.**
A plan that sells the add-on turns its quota into a threshold, and the only
other limit on a month's invoice is how often the key is called. A cap is the
workspace's own answer to that, so it is set here rather than at the gateway,
which is never told it exists. It counts units past the quota and not money:
units are the figure this application owns — `meter` counts them and the report
carries them — while a unit's price is Stripe's, so a ceiling in money would
have to be divided by a figure the customer cannot see and would silently buy
them fewer messages the day that price moved. Zero is a cap a customer may set,
and means the quota is a ceiling again; no cap at all is a different answer from
zero, which is why the column is nullable and why every workspace from before
caps existed goes on being billed for the add-on it pays for. It lives on the
tenant rather than the subscription, because the subscription's columns mirror
what the gateway sold and move on its webhooks, while a cap outlives a workspace
that cancels and subscribes again — exactly as its usage counters do. The cap
holds in two places or it holds in neither: `/api/assistant` refuses the request
that would take the month past it, and the report clamps the figure it sends.
The clamp is the half that is about money and the half that has to be right,
because the counter goes on counting calls that are refused — a month that ran
into its ceiling ends with a counter above it, and reporting `used - limit` would
invoice for precisely the units the cap was set to prevent.

**Changing plan moves a price, not a status.**
Upgrading mid-cycle does go through the app, because it is not the thing
cancelling is. `/api/plan-change` quotes the proration with
`invoices.retrieveUpcoming` and charges nothing; confirming sends back the
instant that quote was computed at, so Stripe bills the amount the customer was
shown rather than what it would work out whenever they got round to clicking,
and a quote too old for that is refused instead of silently repriced. Confirming
writes nothing here: Stripe stores the new plan on the subscription and
snapshots it onto the proration invoice, and `planKey` moves when that invoice is
paid. A card that declines therefore leaves the tenant on the plan they are
still paying for, and a renewal raised before the upgrade but delivered after it
cannot put them back on the plan they left — it is older than the period already
stored, so it moves the dates and nothing else. The account page is where a
customer does this: the picker draws a button only for the plans
`planChangeOptions` allows — the eligibility rule folded over `PLANS`, so the
page cannot offer a change the route then refuses — and it asks for the price
on the click rather than with the page, because a proration rendered at page
load is stale before anyone reads it.

**A dunning notice is claimed before it is sent.**
A failed renewal mails the customer; a cancellation says goodbye. Both claim
the provider's event id in `DunningNotice` before anything is rendered, so a
second attempt loses on the primary key rather than on a check of whether a
mail already went out — the same shape as `applyEvent`, and it holds for a
manual replay and not just for the one caller that runs first today. Sending
happens after `applyEvent` and never inside it: the route answers 200 once the
signature verifies, and a mail server that is down must not make Stripe
redeliver a status change that already landed. A refused send is therefore an
outcome rather than an exception, and it deletes its own claim, because a row
there means a mail went out and one that did not would block the retry as well
as lie. Only a transition that really happened is worth writing about, so the
notice reads the outcome: a replay, a lost race, and a renewal on an
already-active subscription all mail nobody. The past-due mail links to the
account page rather than to a portal link — the provider's are single-use and
expire in minutes, so one minted at send time would be dead on arrival.

**A cap warning is claimed per month, because there is no event to claim.**
A ceiling the customer cannot see coming is a key that stops working
mid-month, so `/api/assistant` writes to them twice: once at a line below the
cap, while the add-on is still serving calls and the ceiling can still be
moved, and once on the first call it refuses. Where that first line sits is the
workspace's own, and four fifths is only where it sits for one that has never
said otherwise. It is sent from that request and
not from a job, because the news is that a key has just started failing and a
nightly sweep would say it a day late — and because the request already holds
the figures, having metered the call and read the cap and the line in one row
to decide whether to serve it. The claim is the same shape as a dunning notice's with the one part a
counter cannot borrow: nothing was delivered, so there is no event id to key
it by. A counter that has crossed a line stays crossed for every call after it,
and without a claim a workspace sitting at 81% of its cap would be mailed once
per request for the rest of the month — so `CapNotice` is keyed by (tenant,
month, kind), the second request past the line loses the insert, a refused send
deletes its own row rather than silencing the month, and the month rolling over
is what makes it news again. The mail is sent before the refusal is returned
and its failures are swallowed, for the reason the dunning hook swallows
them: a gate in front of a paid feature must not start refusing calls because
a mail server is down.

**The warning line is the customer's, in percent, with a floor and a ceiling
of its own.** Four fifths is the wrong distance for two customers at once: one
that can absorb a pause wants to hear late, and one that cannot wants the room
to raise its ceiling before anything stops. So `capWarnPct` sits beside the cap
on the tenant and `/api/cap-warning` moves it, as its own route and its own
section on the account page — the two settings are written at different
moments, and a body carrying both would make each save a statement about the
other. It is a whole percent of the cap rather than a number of units, so it
keeps its distance when the cap moves, and the figure stored is the figure
typed: a fraction derived from it would be the nearest double to a quotient,
and would put one workspace's line a unit off another's on the same ceiling.
Null is the absence of an answer rather than a line at nothing, which is what
every row from before the column carries, and what an emptied field asks for
again. The bounds are 1 and 99 because both ends stop being a warning: at
nothing it fires on the first unit past the quota, which a cap of zero already
says on its own, and at a hundred it lands on the unit that is already being
refused — the one moment the mail exists to beat. The request in front of a
billable call reads the ceiling and the line from one row, so the rule in
`domain/cap-warning.ts` stays pure and the calls nowhere near a warning cost
no second query.

**A notice is written in the language the workspace recorded, not the one a
page was last rendered in.**
The pages take their locale from the URL and let next-intl negotiate it against
the browser. A notice has neither: it is composed by a webhook Stripe sent, or
by the request that ran a month into its cap, and in both there is no reader
attached and no address to read a language off. So the language is a column on
the tenant, set on the account page, and null on it is kept distinct from the
default — a workspace that has never chosen is not one that chose English, and
keeping the two apart is what lets a second default be argued about later
without overruling the rows that asked for the first. A locale we do not
publish reads as nothing said rather than as an error, because a notice that a
renewal failed is worth more in the wrong language than not at all. The copy
comes off the same message files the pages use, through a translator that needs
no request, so there is one place to write a sentence and the two files have to
agree key for key or the build says so. The links carry the prefix too: a mail
written in Vietnamese that opens `/en/account` has given up the half of the
language the reader actually clicks on. What Stripe sends — the receipts, the
card-expiry warnings — is composed by Stripe from its own customer record, so
choosing a language writes it across to that record as well, and a workspace
stops being addressed in two languages by the same product.

**The column is written before the gateway is told, and the gateway being down
does not cost the customer their choice.**
Those are two halves of one answer with different guarantees behind them: the
column is ours and decides every notice this application composes, and the
gateway's copy is a row at Stripe we can only ask for. So `/api/locale` writes
its own column first and asks second, reports what the gateway did beside the
saved choice rather than instead of it, and a 200 means the language is in
force for the next notice we compose whatever Stripe said. Making the request
fail on the gateway's answer would pay for the half we do not own with the half
we do — the customer would click again to find out, and the column they had
already set would be the thing in doubt. A workspace that has never subscribed
has no customer at the gateway to write to and is not an error either; the
checkout it eventually opens carries the language. `preferred_locales` only
affects what Stripe composes next, so the next change asks again and nothing
has to be reconciled.

**A replay is the same delivery, asked for a second time.**
An endpoint that was unreachable for an hour leaves a subscription behind the
money that paid for it, and Stripe's retries do not come back once they have
run out. `/api/replay` takes a provider event id, re-fetches that event from the
gateway and hands it to the same `applyEvent` and the same `notifyDunning` the
webhook route calls, in the same order, so a replay inherits the guarantees
instead of restating them: the id is claimed in `WebhookEvent`, the transition
is still conditional in Postgres, and a replayed failed renewal writes to a
customer who was never told while one that did arrive writes to nobody. The
event is read off the gateway and never taken from the request — a payload
posted by hand carries no signature, and accepting one would make this a second,
unsigned writer of everything `applyEvent` decides. The dangerous half is not
idempotency but ownership: an event id names something at Stripe rather than
anything here, so the event is tied back to a subscription first and that
subscription has to be the caller's own, or any signed-in member could type
another workspace's id and move its subscription. The three ways that check can
fail — no such event, no subscription, another workspace — come back as one 404,
because distinguishing them would answer which event ids are real in somebody
else's ledger. `EventReplay` keeps them apart on the inside, with who asked and
what came of it. It is keyed by its own id rather than the event's, since the
same event may be replayed more than once and the attempts after the first are
the ones an audit is read for, and the row is written before the work with its
outcome filled in after: the audit is not a lock — the event id already is one —
so claiming early costs nothing and an attempt that died halfway still names
whoever made it. The in-memory gateway remembers what it delivered only for the
life of one adapter, and the app builds one per request, so unlike the claims
below this one is pinned against the service rather than through a browser.

**Reading a ledger uses a cursor, not an offset.**
The transactions page lists subscription attempts and per-key usage newest
first. `LIMIT n OFFSET n` counts from the start of the result on every request,
so a checkout that lands while someone is on page one slides the boundary down
and page two repeats a row while hiding another — on a list of what a customer
was charged, that is the wrong kind of wrong. A cursor names the last row
served instead, and it is a `(createdAt, id)` pair because two rows written in
the same millisecond would otherwise both sit exactly on the boundary. One row
past the page is fetched to decide whether there is a next one, so no COUNT
grows slower as the table does. The keys are paged before their usage counters
are read, never the other way round: a counter row only exists once a call has
been metered, so joining from the counters would drop every key that has not
been used — which is the row anyone auditing spend is looking for.

**People sign in; machines carry keys.**
A person gets a magic link — Auth.js, sessions in Postgres, no password to
leak. `withSession` resolves the tenant out of the session's membership rows,
`withApiKey` out of the key; neither reads a `tenantId` off the body, and both
bodies are `.strict()`, so a client still sending one gets a 400 rather than
quietly acting on someone else's tenant. A user who belongs to several tenants
names one in `x-tenant-id`, which can only narrow what their session already
grants. Revocation is scoped by the `UPDATE` itself, so the affected-row count
is the ownership check and there is no read-then-write window.

**A browser picks its workspace; the choice is a hint like any other.**
A navigation sets no headers, so the workspace somebody chose is kept in a
cookie and `resolveRequestTenant` is where a page and a route both read it —
one answer, so the screen cannot resolve differently from the refusal. A
cookie is not a claim, though, and the difference is load-bearing: a header
naming a workspace the account does not hold is refused, while a cookie naming
one it has since been removed from is *forgotten*, so losing a membership
leaves the picker rather than a 403 with nothing to click. `SameSite=Lax`
keeps it from being a claim in the other direction — a cross-site POST carries
no cookie, so it meets the same 409 it met before there was anything to
remember, and another site cannot pick which of somebody's workspaces its
forged request lands on. Setting it is the one route outside `withSession`,
because an account in several workspaces is refused there before a handler
runs, and answering that refusal is what the route is for.

**API keys are hashed, scoped and metered.**
A key is `sk_<env>_<48 hex>`; only its SHA-256 is stored, the raw value is
returned once. Scopes (`billing:read`, `assistant:use`, …, with `ns:*` and `*`
for admins) are checked before the handler runs; a monthly quota is counted on
every call and answers 429 once exceeded, with `x-quota-used` / `x-quota-limit`
on every response so clients can back off before being cut off. Unknown and
revoked keys return the same 401 — a distinct message would confirm the key
once existed.

**The end-to-end suite drives the app, not Stripe.**
The three claims a customer would notice — a checkout becomes access, a
replayed webhook changes nothing, access ends with the subscription — are
pinned against `applyEvent` by the unit suite and against a browser by
`tests/e2e`. Those runs need a gateway and CI has no Stripe account, so
`BILLING_PROVIDER=fake` puts the in-memory adapter behind the real routes,
refused once `NODE_ENV` is production because an adapter that signs its own
webhooks would accept anybody's. That leaves the one thing a fake cannot stand
in for: a renewal falls due a month after checkout, which is what Stripe's test
clock exists to skip. So the suite is the clock — it holds the instant,
advances it, and posts the deliveries the gateway would have made by then, as
raw signed bytes at the endpoint Stripe posts to. Signing in seeds the session
row the Auth.js adapter would have written rather than running an SMTP catcher
in CI; the magic link has its own tests, and billing is what this one is for.

## Layout

```
src/
  domain/          pure, no I/O — the rules, and the only place they are written
    billing-event.ts   IBillingProvider + neutral DTOs (the contract)
    assistant.ts       IAssistantProvider + its outcomes, and which of them
                       bills the unit the route counted
    subscription.ts    status enum + legal transitions + event mapping
    entitlements.ts    plans, features, quotas; entitlements as a pure function
    currency.ts        the currencies we sell in, and what a minor unit is worth
    invoice.ts         what an invoice history is, what is not in one, where
                       the windows either side begin, and whether another
                       attempt at an invoice is coming
    overage.ts         what is owed past the quota, and when a month may be billed
    spend-cap.ts       the ceiling a workspace sets on what it will be billed
    cap-warning.ts     which line of that ceiling is worth writing to them about,
                       and where a workspace may move that line to
    notice-locale.ts   which language a workspace is written to in, its links,
                       and what the gateway's own customer is told
    plan-change.ts     when a plan may move, and how long a quoted price holds
    seats.ts           how many seats we sell, and the floor the ones in use set
    membership.ts      which tenant a signed-in caller may act for, and which
                       of them a picker's answer still resolves to
    role.ts            what they may do there, and what keeps a workspace
                       administrable while people come and go
    role-history.ts    which of the writes that set a role is worth recording,
                       and how far back the workspace is shown
    setting-history.ts which of the writes that set a figure is worth
                       recording, and what the table holds instead of it
    invite.ts          who may be offered a seat, and the one an invite holds
    dunning.ts         which status a customer is worth writing to about
    replay.ts          who may replay a provider event, and whose it has to be
    transactions.ts    cursor ordering and the filters the ledger may be read by
  providers/
    index.ts       which adapters the routes get — the real ones unless asked
    stripe.ts      the ONLY file importing `stripe`
    fake.ts        in-memory provider — full flow with no Stripe account
    anthropic.ts   the ONLY file importing the model SDK
    fake-assistant.ts  scripted replies — the gates with no model account
  emails/          react-email templates; HTML and plain text off one tree
    copy.ts            their words, in the reader's language, off the page messages
  server/
    billing.service.ts  the only place a subscription status changes
    usage.ts            metered quota, and the unit back for a call that failed
    usage-report.ts     one closed month of overage, reported at most once
    spend-cap.ts        the tenant's own ceiling and the line below it, where
                        null is an answer in both
    tenant-locale.ts    the language it reads, where null is a different answer
    dunning.ts          claim the event id, render, send — at most once
    cap-warning.ts      claim the month, render, send — at most once a month
    replay.ts           re-fetch one event, re-apply it, record who asked
    role-history.ts     write down a role as it is granted, inside the caller's
                        own transaction, and read the grants back
    setting-history.ts  write down a setting as it moves, inside the setter's
                        own transaction, and read the changes back
    assistant.ts        ask whichever model this deployment is wired to
    mailer.ts           the SMTP seam, so tests can read what was composed
    with-session.ts     session → tenant, for human callers
    workspaces.ts       the names on the workspaces a session may choose between
    roster.ts           who holds a seat: the members, and the open invites
    invites.ts          offer a seat, withdraw it, take it on a sign-in
    transactions.ts     the two paginated reads behind the transactions page
  app/
    api/webhooks/stripe  verify → claim → apply → notify
    api/auth             Auth.js magic-link sign-in
    api/checkout         start a subscription (tenant from the session)
    api/keys             mint / revoke API keys (hash stored, raw shown once)
    api/assistant        a paid feature: api key → scope → entitlement → quota,
                         the mail when that quota's ceiling comes up, and the
                         model behind all of it
    api/portal           a link into Stripe's billing portal, for the caller's tenant
    api/plan-change      quote a proration, then change plan at the quoted price
    api/replay           re-apply one provider event by id, for the caller's tenant
    api/usage-report     report a closed month's overage, for a `billing:write` key
    api/spend-cap        read or move the ceiling on this workspace's overage
    api/cap-warning      read or move the line below it the warning goes out at
    api/locale           read or set the language this workspace is written to in,
                         and tell the gateway to compose its own mail in it
    api/invites          the roster; offer a seat to an address, or withdraw it
    api/members          take somebody out of the workspace, freeing their seat,
                         or set what they may do while they are in it
    api/workspace        which workspaces this session may act for, and the one
                         this browser is looking at
    [locale]/            pricing, account and transactions pages, en + vi
tests/               337 unit + 191 integration against real Postgres
  e2e/               Playwright: checkout, replay, the cancel drop, the plan
                     change, the invoice list, the spend cap, the seat an
                     invite holds
```

## Run it

```bash
pnpm install
cp .env.example .env        # fill in Stripe test keys and an SMTP url
pnpm db:up                  # Postgres on :5433
pnpm db:push
pnpm dev

# in another terminal — gives you STRIPE_WEBHOOK_SECRET
pnpm stripe:listen
```

Sign in at `/api/auth/signin` — Auth.js's own page is enough to click a magic
link. First sign-in provisions a tenant for the address, joins the tenant
already seeded with it, or — if a workspace has invited the address — joins
that one instead. An address that was invited while it already had a workspace
of its own holds two, and `/account` asks which one to open before it draws
anything; the choice stays at the top of the page, so switching is a click
rather than a sign-out. `/account` then shows what that tenant may do, the
plans it can move to, the seats it is paying for and who is holding them, the
ceiling it has set on what it will be billed past its quota, the language it is
written to in, the invoices it has been issued, and the link into Stripe's
portal; the portal needs to be
enabled once, in the Stripe dashboard under Settings → Billing → Customer
portal. `/admin` lists that tenant's subscription
attempts and what each API key spent, a page at a time, and is where an event
the endpoint missed is replayed by id.

Inviting somebody needs that SMTP url to work: the invite is the mail, so a
send that fails holds no seat and says so, rather than leaving a row behind for
a person who was never written to. The invited address then signs in at the
same page everybody else does — there is no link in the mail to click, because
the seat is held for the address rather than for a token.

A closed month's overage is reported by posting to `/api/usage-report` with an
API key scoped `billing:write` — once a month, from whatever cron the
deployment has. Posting it twice bills nothing twice, so a scheduler that fires
late or fires again is safe to point at it.

```bash
pnpm test        # unit tests run anywhere; integration tests need DATABASE_URL
pnpm test:e2e    # Playwright; starts the app itself, also needs DATABASE_URL
pnpm typecheck
```

CI runs typecheck plus the full suite against a real Postgres service container
on every push, and the end-to-end suite beside it in a job with a browser.

## What is deliberately not here

- **A dunning schedule.** Entering `PAST_DUE` and leaving it now mails the
  customer, and the account page says when Stripe will try the card again, but
  nothing here decides when the retries run out: Stripe's own retry settings
  do, and the cancellation they end in arrives as a webhook like any other. The
  date is read off the invoice and shown, never set, and a row Stripe has
  stopped retrying says so — what follows it is an invoice the customer pays
  themselves or a cancellation we are told about, and neither is on a clock
  kept here. The mails are composed in the language the workspace recorded, and
  choosing one writes it across to Stripe's customer record so the receipt and
  the card-expiry warning Stripe sends itself match; what is missing here is
  the schedule, not the language it is announced in or the next date on it.
- **Tax and receipts.** Stripe Tax and Stripe's hosted documents cover this
  better than an application ever will. The account page lists the invoices and
  links to each one, but nothing here composes a document, works out what is
  owed in tax, or sends a receipt.
- **A list of the whole archive at once.** The window is still the last twelve,
  which is as far back as all but a few customers ever read, and the archive
  on either side of it is reached a window at a time through Stripe's own
  cursors: a link to older invoices, one back up to the window in front, and
  one to the newest. Reading the archive in a single request is what is not
  here — it would make every customer wait for the year somebody's accountant
  asks for once. Nor is a page number or a count of how many windows there
  are, which a cursor cannot answer without walking to the end to find out.
- **A role between admin and member, or one scoped to part of a workspace.**
  There are two, and the division between them is whole: an admin may make
  every change here and a member may make none. Somebody who should be able to
  mint a credential but not move the cap, or read the invoices but not the
  usage, has no role to be given — and inventing one would mean a matrix of
  roles against actions in place of the single predicate, which is a table to
  keep true rather than a rule to read. "Admin" on the transactions page is
  still not one of these: it means the workspace the caller belongs to, not a
  view across tenants, and there is no role here that sees past one workspace.
- **A past for the plan, or for the value a change replaced.** The grants are
  kept, and so are the three settings a workspace sets on itself — the cap, the
  warning line and the notice language. The plan is not: it moves on a paid
  invoice rather than on a form here, so what it used to be is already readable
  on the invoices that billed it, and a row of ours beside them would be a
  second answer to what a customer was on in March. Neither table holds what
  the setting or the role used to be, only what it became: a row is written
  only when something moved, so the row below it is the value before, and a
  second column saying so would be the same fact stored twice — wrong the first
  time one of them was backfilled. The founding admin is not among the grants
  either — the account that opened a workspace holds the role from the moment
  the workspace existed, which is nobody's grant to record, and the
  membership's own date says when.
- **Two workspaces open at once, or a workspace in the url.** The choice a
  picker makes is one cookie for the whole site, so a second tab is the same
  workspace as the first and switching in one switches both — and a page's
  address says nothing about which workspace it was read for, so a link to
  `/en/account` sent to a colleague opens theirs. Putting the workspace in the
  path instead would make every address self-contained, and it would also make
  it the one thing on the page a reader can edit: the id would be a request
  naming a tenant, back on the footing `x-tenant-id` is on, with every link in
  the app rewritten to carry it. The reader this is for holds two workspaces
  and works in one of them at a time.
- **An end-to-end run against Stripe itself.** The suite drives the real
  routes with the in-memory gateway, so it proves this application's guarantees
  and none of Stripe's. Pointing it at a test-mode account and a real test
  clock would need credentials CI does not have, and would then fail for
  Stripe's outages as readily as for a bug here.
- **Converting between currencies.** Each price is chosen per currency rather
  than computed from a rate, so nothing here reads one — and nothing moves a
  live subscription from one currency to another, because the gateway will not:
  a customer who wants to be billed in the other one cancels and subscribes
  again. Local payment methods and per-currency tax are Stripe's to configure.
- **A word to a workspace with no ceiling.** Where the warning goes out is the
  customer's to set, but a workspace that set no cap hears nothing at all,
  because it has no line to cross. What it would want
  warning about is the size of the bill, and turning the counter into money
  needs the gateway's prices, which is the same reason the cap counts units.
  Nor is there a setting for no warning at all: the line has a default and a
  floor, because a cap that stops serving calls in silence is the thing the
  mail exists to prevent.
- **A scheduler.** The overage job is a route a machine credential posts to;
  what calls it once a month is the deployment's cron. A single run across
  every workspace would need an operator credential, which is the same thing
  invites and roles are missing above — so the job is scoped to the caller's
  own tenant, and a month nobody asks about is simply not reported. The claim
  means a late run still bills it correctly, not that one happens.
- **Overage on the invoice for the month it was used in.** A usage record is
  billed on whichever of the gateway's own periods is open when it arrives, and
  a UTC month is our quota bucket rather than its billing cycle — so September's
  overage rides the next invoice instead of September's. Lining the two up would
  mean counting the quota on the subscription's anniversary, which is a
  different product.
- **A conversation, or a streamed one.** A call is one prompt and one reply,
  and the reply arrives whole. Nothing here keeps a thread, so a question about
  the answer before it has to carry its own context; and a caller waiting on a
  long answer waits for the whole of it. Both belong to whatever product is
  sold on top of this one. A thread is rows this slice has no use for, and
  streaming would mean deciding what a connection dropped halfway through has
  billed — the one question the counter in front of the call answers in a
  single place, and would then answer in two.
