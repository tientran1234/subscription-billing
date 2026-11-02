/**
 * Every provider must pass this suite unchanged. That is what makes "swap the
 * gateway without touching business logic" a fact instead of a hope.
 */
import { describe, expect, it } from "vitest";
import type Stripe from "stripe";
import { WebhookVerificationError, type IBillingProvider } from "@/domain/billing-event";
import { FakeProvider } from "@/providers/fake";
import { INVOICE_HISTORY_LIMIT } from "@/domain/invoice";
import {
  StripeProvider,
  licensedItemOf,
  meteredItemOf,
  normalize,
  normalizeInvoice,
  windowBefore,
} from "@/providers/stripe";

function contract(name: string, make: () => IBillingProvider) {
  describe(name, () => {
    it("rejects a webhook whose signature does not match", async () => {
      const provider = make();
      await expect(
        provider.verifyWebhook('{"providerEventId":"evt_1"}', "not-a-signature"),
      ).rejects.toBeInstanceOf(WebhookVerificationError);
    });

    // The list is exhaustive on purpose. A subscription's status may only
    // change through the state machine in applyEvent, so the only way this app
    // is allowed to offer a cancel or a card update is by handing the customer
    // a link to the provider's own portal. An adapter growing a
    // `cancelSubscription` would be a second writer, and fails here.
    //
    // `changePlan` is on the list because it is not one: it moves a price, and
    // the plan it moves to reaches us on the invoice that pays for it, like
    // every other fact. `fetchEvent` only reads: it hands business logic an
    // event the provider already delivered, which is what a replay re-applies.
    // `reportUsage` tells the provider what to put on its next invoice and
    // decides nothing: what is owed is computed before it is called, and
    // whether the month has been reported is a claim in our own tables.
    // `listInvoices` only reads, and nothing is kept from what it reads: an
    // invoice history is the gateway's own documents, so a copy of one here
    // would be a second answer to what a customer was charged.
    // `setCustomerLocale` writes, but writes a preference on the customer and
    // not a subscription: it tells the gateway which language to compose its
    // own receipts in, nothing comes back from it, and no status could move
    // because of it.
    it("exposes no way to change a subscription's status", () => {
      const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(make()))
        .filter((m) => m !== "constructor" && !EXTRAS[name]?.includes(m))
        .sort();
      expect(methods).toEqual([
        "changePlan",
        "createCheckout",
        "createPortalSession",
        "fetchEvent",
        "listInvoices",
        "previewPlanChange",
        "reportUsage",
        "setCustomerLocale",
        "verifyWebhook",
      ]);
    });
  });
}

/** Helpers a provider may add for the tests — never part of the contract. */
const EXTRAS: Record<string, string[]> = { fake: ["sign"] };

contract("fake", () => new FakeProvider());
contract("stripe", () => new StripeProvider("sk_test_x", "whsec_x"));

describe("fake provider", () => {
  it("round-trips a signed event", async () => {
    const provider = new FakeProvider();
    const body = JSON.stringify({
      providerEventId: "evt_1",
      type: "subscription_activated",
      providerRef: "sub_1",
    });
    const event = await provider.verifyWebhook(body, provider.sign(body));
    expect(event).toMatchObject({ providerEventId: "evt_1", type: "subscription_activated" });
  });

  it("hands back an event it delivered, and nothing for an id it never sent", async () => {
    const provider = new FakeProvider();
    const body = JSON.stringify({
      providerEventId: "evt_replay",
      type: "payment_failed",
      providerRef: "sub_1",
    });
    await provider.verifyWebhook(body, provider.sign(body));

    // The same event, so a replay cannot apply something the delivery did not.
    await expect(provider.fetchEvent("evt_replay")).resolves.toMatchObject({
      providerEventId: "evt_replay",
      type: "payment_failed",
      providerRef: "sub_1",
    });
    // Null rather than a throw: an id the gateway has nothing under is how a
    // mistyped replay arrives, and the rule in domain/replay.ts refuses it.
    await expect(provider.fetchEvent("evt_never_sent")).resolves.toBeNull();
  });

  it("returns a portal url for the customer it was asked about", async () => {
    const { portalUrl } = await new FakeProvider().createPortalSession({
      customerRef: "cus_local",
      returnUrl: "https://x/account",
    });
    expect(portalUrl).toMatch(/^https?:\/\//);
    expect(portalUrl).toContain("cus_local");
  });

  it("lists the invoices of the customer it was asked about, and no more than asked", async () => {
    const provider = new FakeProvider();
    const { invoices } = await provider.listInvoices({ customerRef: "cus_local", limit: 2 });

    expect(invoices).toHaveLength(2);
    // Whose invoices these are is the one thing this call can get wrong
    // without anybody noticing, so the fake puts the customer in the ids.
    for (const invoice of invoices) expect(invoice.id).toContain("cus_local");
    // A limit the gateway ignored would be a page longer than the one the
    // product asked for, and on a slow account that is the whole archive.
    const narrower = await provider.listInvoices({ customerRef: "cus_local", limit: 1 });
    expect(narrower.invoices).toHaveLength(1);
  });

  it("says whether anything is behind the window it handed back", async () => {
    // The gateway's own answer, and the only thing that can give one: a window
    // filled to the limit may still be the last, so the page cannot tell from
    // a count whether there is anywhere to continue to.
    const provider = new FakeProvider();
    const short = await provider.listInvoices({ customerRef: "cus_local", limit: 2 });
    expect(short.hasMore).toBe(true);

    const whole = await provider.listInvoices({
      customerRef: "cus_local",
      limit: INVOICE_HISTORY_LIMIT,
    });
    expect(whole.hasMore).toBe(false);
  });

  it("reads the window that starts after the cursor it is given", async () => {
    const provider = new FakeProvider();
    const first = await provider.listInvoices({ customerRef: "cus_local", limit: 2 });
    const second = await provider.listInvoices({
      customerRef: "cus_local",
      limit: 2,
      startingAfter: first.invoices[first.invoices.length - 1].id,
    });

    // After, not from: a window that re-served the invoice the cursor names
    // would repeat a row on every page, and a customer paging an archive would
    // read the same month over and over.
    const ids = first.invoices.map((invoice) => invoice.id);
    for (const invoice of second.invoices) expect(ids).not.toContain(invoice.id);
    expect(second.invoices.length).toBeGreaterThan(0);
    expect(second.hasMore).toBe(false);
  });

  it("says whether anything is in front of the window it handed back", async () => {
    // Not something the page can count its way to either: a window is in front
    // of another only because of where the read started, and the gateway is
    // the only thing that knows where that was.
    const provider = new FakeProvider();
    const newest = await provider.listInvoices({ customerRef: "cus_local", limit: 1 });
    expect(newest.hasNewer).toBe(false);

    const behind = await provider.listInvoices({
      customerRef: "cus_local",
      limit: 1,
      startingAfter: newest.invoices[0].id,
    });
    expect(behind.hasNewer).toBe(true);
  });

  it("reads the window that ends before the cursor it is given", async () => {
    const provider = new FakeProvider();
    const second = await provider.listInvoices({
      customerRef: "cus_local",
      limit: 1,
      startingAfter: "in_fake_cus_local_0",
    });
    const third = await provider.listInvoices({
      customerRef: "cus_local",
      limit: 1,
      startingAfter: second.invoices[0].id,
    });

    // Back up from the third window and the second is what comes back — not
    // the newest, which is what a cursor read as "start again" would serve.
    // The way up the archive is a position like the way down, and that is
    // what makes it one id in the url instead of a trail of every window
    // visited on the way here.
    const back = await provider.listInvoices({
      customerRef: "cus_local",
      limit: 1,
      endingBefore: third.invoices[0].id,
    });
    expect(back.invoices.map((invoice) => invoice.id)).toEqual(
      second.invoices.map((invoice) => invoice.id),
    );

    // Before, not from, by the same rule the forward cursor follows.
    for (const invoice of back.invoices) {
      expect(third.invoices.map((i) => i.id)).not.toContain(invoice.id);
    }
  });

  it("knows the newest window is the newest when it is reached from behind", async () => {
    // The whole of what a backward read has to get right. A window arrived at
    // from below looks exactly like any other, so an adapter that cannot tell
    // the top of the archive would offer a link in front of the newest
    // invoices — and the window behind that link is empty.
    const provider = new FakeProvider();
    const windows = [];
    let cursor: string | undefined;
    for (let i = 0; i < 3; i++) {
      const page = await provider.listInvoices({
        customerRef: "cus_local",
        limit: 1,
        startingAfter: cursor,
      });
      windows.push(page);
      cursor = page.invoices.at(-1)?.id;
    }

    const middle = await provider.listInvoices({
      customerRef: "cus_local",
      limit: 1,
      endingBefore: windows[2].invoices[0].id,
    });
    expect(middle.hasNewer).toBe(true);
    // Something older always exists on a backward read: the invoice the
    // cursor named is itself behind the window that came back.
    expect(middle.hasMore).toBe(true);

    const newest = await provider.listInvoices({
      customerRef: "cus_local",
      limit: 1,
      endingBefore: windows[1].invoices[0].id,
    });
    expect(newest.invoices.map((i) => i.id)).toEqual(windows[0].invoices.map((i) => i.id));
    expect(newest.hasNewer).toBe(false);
  });

  it("refuses a backward cursor it never issued", async () => {
    await expect(
      new FakeProvider().listInvoices({
        customerRef: "cus_local",
        limit: 2,
        endingBefore: "in_not_ours",
      }),
    ).rejects.toThrow();
  });

  it("refuses a cursor it never issued rather than starting again", async () => {
    // Starting again would hand the caller the newest invoices under a link
    // that said "older", which reads as an archive that has lost everything
    // behind the cursor. An error is the honest answer, and the account page
    // turns it into "could not be read" rather than into an empty history.
    await expect(
      new FakeProvider().listInvoices({
        customerRef: "cus_local",
        limit: 2,
        startingAfter: "in_not_ours",
      }),
    ).rejects.toThrow();
  });

  it("plans another attempt at the invoice it holds unpaid, and none at the rest", async () => {
    // The fixture the account page and the browser suite read a date off. A
    // gateway plans an attempt at what is owed and nothing at what is settled,
    // so a fake that dated every row would prove the page draws a date it
    // would never be given.
    const provider = new FakeProvider();
    const { invoices } = await provider.listInvoices({
      customerRef: "cus_local",
      limit: INVOICE_HISTORY_LIMIT,
    });

    const owed = invoices.filter((invoice) => invoice.status === "open");
    expect(owed).toHaveLength(1);
    expect(owed[0].nextAttemptAt).toBeInstanceOf(Date);

    for (const invoice of invoices.filter((i) => i.status !== "open")) {
      expect(invoice.nextAttemptAt).toBeNull();
    }
  });

  it("hands back the draft it is assembling rather than filtering it out", async () => {
    // The adapter normalizes what the gateway has; which invoices are history
    // is domain/invoice.ts's rule, and an adapter that applied half of it
    // would put the rule in two places for the next adapter to get wrong.
    const { invoices } = await new FakeProvider().listInvoices({
      customerRef: "cus_local",
      limit: INVOICE_HISTORY_LIMIT,
    });
    expect(invoices.some((invoice) => invoice.status === "draft")).toBe(true);
    // And it carries no document, which is why showing one would be a row
    // with an amount and nothing to open.
    const draft = invoices.find((invoice) => invoice.status === "draft");
    expect(draft).toMatchObject({ number: null, hostedUrl: null, pdfUrl: null });
  });

  it("bills the plan change as of the instant it quoted", async () => {
    const provider = new FakeProvider();
    const preview = await provider.previewPlanChange({
      providerRef: "sub_1",
      priceRef: "price_scale",
    });
    const { prorationDate } = preview;

    expect(preview.amountDueMinor).toBeTypeOf("number");
    // The instant the quote was computed at: confirming sends it back, which is
    // what stops the customer being billed for a price they were never shown.
    expect(prorationDate.getTime()).toBeLessThanOrEqual(Date.now());

    await provider.changePlan({
      providerRef: "sub_1",
      priceRef: "price_scale",
      planKey: "scale",
      prorationDate,
    });

    expect(provider.planChanges).toHaveLength(1);
    expect(provider.planChanges[0].prorationDate).toEqual(prorationDate);
  });

  it("reports the units it is handed, under the period they were counted in", async () => {
    const provider = new FakeProvider();
    await provider.reportUsage({ providerRef: "sub_1", quantity: 500, period: "2026-09" });

    // The period rides along so a second report of the same month is a no-op
    // at the gateway too, not only against our own claim.
    expect(provider.usageReports).toMatchObject([
      { providerRef: "sub_1", quantity: 500, period: "2026-09" },
    ]);
  });

  it("records the language on the customer it was asked about", async () => {
    const provider = new FakeProvider();
    await provider.setCustomerLocale({ customerRef: "cus_1", preferredLocales: ["vi"] });

    // Whose customer matters as much as which language: this write lands on a
    // row at the gateway, and setting it on another workspace's would be the
    // one thing it could do wrong that nobody would see.
    expect(provider.customerLocales).toMatchObject([
      { customerRef: "cus_1", preferredLocales: ["vi"] },
    ]);
  });

  it("asks the gateway for the metered add-on when the plan sells one", async () => {
    const provider = new FakeProvider();
    await provider.createCheckout({
      subscriptionId: "sub_metered",
      planKey: "pro",
      priceRef: "price_pro",
      overagePriceRef: "price_overage",
      successUrl: "https://x/ok",
      cancelUrl: "https://x/no",
    });
    expect(provider.checkouts).toMatchObject([{ overagePriceRef: "price_overage" }]);
  });

  it("returns a checkout url and a reference", async () => {
    const result = await new FakeProvider().createCheckout({
      subscriptionId: "sub_local",
      planKey: "pro",
      priceRef: "price_x",
      successUrl: "https://x/ok",
      cancelUrl: "https://x/no",
    });
    expect(result.checkoutUrl).toMatch(/^https?:\/\//);
    expect(result.checkoutRef).toBeTruthy();
  });

  it("records the seats a checkout asked for, and bills the change at the same count", async () => {
    const provider = new FakeProvider();
    await provider.createCheckout({
      subscriptionId: "sub_team",
      planKey: "pro",
      priceRef: "price_x",
      seats: 4,
      successUrl: "https://x/ok",
      cancelUrl: "https://x/no",
    });
    await provider.previewPlanChange({ providerRef: "sub_team", priceRef: "price_x", seats: 6 });
    await provider.changePlan({
      providerRef: "sub_team",
      priceRef: "price_x",
      planKey: "pro",
      seats: 6,
      prorationDate: new Date(),
    });

    expect(provider.checkouts).toMatchObject([{ seats: 4 }]);
    // The quote and the change have to name the same count, or the customer is
    // billed for a number of seats they were never shown a price for.
    expect(provider.previews).toMatchObject([{ seats: 6 }]);
    expect(provider.planChanges).toMatchObject([{ seats: 6 }]);
  });

  it("buys in the currency it was asked for, and quotes the change in that one", async () => {
    const provider = new FakeProvider();
    await provider.createCheckout({
      subscriptionId: "sub_vn",
      planKey: "pro",
      priceRef: "price_x",
      currency: "vnd",
      successUrl: "https://x/ok",
      cancelUrl: "https://x/no",
    });
    const preview = await provider.previewPlanChange({
      providerRef: "sub_vn",
      priceRef: "price_scale",
      currency: "vnd",
    });

    expect(provider.checkouts).toMatchObject([{ currency: "vnd" }]);
    // A gateway bills a subscription in the currency it was created with, so a
    // quote that came back in another one is an amount nobody could be charged.
    expect(preview.currency).toBe("vnd");
  });

  it("records the trial a checkout asked for", async () => {
    const provider = new FakeProvider();
    await provider.createCheckout({
      subscriptionId: "sub_trial",
      planKey: "pro",
      priceRef: "price_x",
      trialDays: 14,
      successUrl: "https://x/ok",
      cancelUrl: "https://x/no",
    });
    expect(provider.checkouts).toMatchObject([{ planKey: "pro", trialDays: 14 }]);
  });
});

describe("stripe subscription items", () => {
  const licensed = { id: "si_plan", price: { recurring: { usage_type: "licensed" } } };
  const metered = { id: "si_meter", price: { recurring: { usage_type: "metered" } } };

  // Both halves of this are silent when they are wrong: a plan change that
  // repriced the meter would bill the customer for a plan they never chose,
  // and a usage record against the licensed item is refused by Stripe. The
  // order the two items come back in is not promised, so neither can be found
  // by position.
  it("finds the plan and the meter whichever order they arrive in", () => {
    expect(licensedItemOf([metered, licensed])?.id).toBe("si_plan");
    expect(meteredItemOf([licensed, metered])?.id).toBe("si_meter");
  });

  it("finds the plan on a subscription bought before the add-on was sold", () => {
    expect(licensedItemOf([licensed])?.id).toBe("si_plan");
    // Undefined rather than a throw: the caller knows whether this
    // subscription is supposed to carry a meter, and `reportUsage` is the one
    // that refuses.
    expect(meteredItemOf([licensed])).toBeUndefined();
  });

  it("takes an item with no recurring price at all for the plan", () => {
    // A one-off line is not a meter, and guessing otherwise would report usage
    // against something that cannot carry it.
    expect(licensedItemOf([{ id: "si_once" }])?.id).toBe("si_once");
    expect(meteredItemOf([{ id: "si_once" }])).toBeUndefined();
  });
});

const stripeInvoice = (over: Record<string, unknown>) =>
  ({
    id: "in_1",
    number: "ACME-0001",
    created: 1_800_000_000,
    status: "paid",
    total: 2_900,
    currency: "usd",
    hosted_invoice_url: "https://stripe.test/i/one",
    invoice_pdf: "https://stripe.test/i/one.pdf",
    ...over,
  }) as unknown as Stripe.Invoice;

describe("stripe invoice normalisation", () => {
  it("carries the document, the total and the month it was raised in", () => {
    expect(normalizeInvoice(stripeInvoice({}))).toEqual({
      id: "in_1",
      number: "ACME-0001",
      createdAt: new Date(1_800_000_000 * 1000),
      status: "paid",
      totalMinor: 2_900,
      currency: "usd",
      hostedUrl: "https://stripe.test/i/one",
      pdfUrl: "https://stripe.test/i/one.pdf",
      nextAttemptAt: null,
    });
  });

  it("keeps the total of an invoice that was not paid", () => {
    // `amount_paid` on a failed renewal is zero, and a history that read it
    // would show nothing owed on the one row a past-due customer came for.
    const invoice = normalizeInvoice(
      stripeInvoice({ status: "open", total: 2_900, amount_paid: 0 }),
    );
    expect(invoice).toMatchObject({ status: "open", totalMinor: 2_900 });
  });

  it("reports no document rather than undefined when Stripe hosts none", () => {
    // Null, not undefined: the page branches on it, and an invoice Stripe has
    // not finalized has neither of these.
    expect(
      normalizeInvoice(stripeInvoice({ hosted_invoice_url: null, invoice_pdf: null })),
    ).toMatchObject({ hostedUrl: null, pdfUrl: null });
  });

  it("carries the attempt Stripe has planned at an invoice it will retry", () => {
    // Stripe's figure and Stripe's schedule: its retry settings decide when
    // the card is tried again, and this is the only place that date is read.
    const invoice = normalizeInvoice(
      stripeInvoice({ status: "open", next_payment_attempt: 1_800_600_000 }),
    );
    expect(invoice.nextAttemptAt).toEqual(new Date(1_800_600_000 * 1000));
  });

  it("reports no attempt rather than undefined when Stripe has none planned", () => {
    // Null, like the documents above: the page branches on it, and an invoice
    // Stripe has stopped retrying is one a customer has to pay themselves.
    expect(normalizeInvoice(stripeInvoice({ next_payment_attempt: null })).nextAttemptAt).toBeNull();
  });

  it("reads a status it does not recognise as a draft", () => {
    // The safe way round: a draft is the one status this list never shows, so
    // a gateway that will not say whether an invoice was issued cannot make us
    // tell a customer they were charged.
    expect(normalizeInvoice(stripeInvoice({ status: null })).status).toBe("draft");
    expect(normalizeInvoice(stripeInvoice({ status: "something_new" })).status).toBe("draft");
  });
});

const stripeEvent = (type: string, object: unknown) =>
  ({ id: "evt_stripe_1", type, data: { object } }) as unknown as Stripe.Event;

describe("stripe normalisation", () => {
  it("activates from a completed checkout and carries both refs", () => {
    const event = normalize(
      stripeEvent("checkout.session.completed", {
        id: "cs_1",
        subscription: "sub_1",
        customer: "cus_1",
        metadata: { planKey: "pro" },
      }),
    );
    expect(event).toMatchObject({
      type: "subscription_activated",
      checkoutRef: "cs_1",
      providerRef: "sub_1",
      customerRef: "cus_1",
      planKey: "pro",
    });
  });

  // The session takes no money when the plan it is for has a trial, so reading
  // it as an activation would spend the trial in the same millisecond it
  // started — and the customer's first invoice would then arrive as a renewal
  // of a month they were never charged for.
  it("starts a trial, not a subscription, when the checkout granted one", () => {
    const event = normalize(
      stripeEvent("checkout.session.completed", {
        id: "cs_trial",
        subscription: "sub_trial",
        customer: "cus_trial",
        metadata: { planKey: "pro", trialDays: "14" },
      }),
    );
    expect(event).toMatchObject({
      type: "subscription_trialing",
      checkoutRef: "cs_trial",
      providerRef: "sub_trial",
      customerRef: "cus_trial",
      planKey: "pro",
    });
  });

  it("treats a checkout with no trial on it as the activation it is", () => {
    const event = normalize(
      stripeEvent("checkout.session.completed", {
        id: "cs_paid",
        metadata: { planKey: "pro", trialDays: "0" },
      }),
    );
    expect(event.type).toBe("subscription_activated");
  });

  it("maps the trial-ending warning to its own type, and carries the refs", () => {
    // Its own type rather than `unknown`: the event log is read by people, and
    // "a trial is about to lapse" is worth finding there when the invoice that
    // follows it fails.
    expect(
      normalize(
        stripeEvent("customer.subscription.trial_will_end", {
          id: "sub_ending",
          customer: "cus_ending",
        }),
      ),
    ).toMatchObject({
      type: "trial_ending",
      providerRef: "sub_ending",
      customerRef: "cus_ending",
    });
  });

  it("reads an expanded subscription object, not just an id", () => {
    const event = normalize(
      stripeEvent("checkout.session.completed", { id: "cs_2", subscription: { id: "sub_2" } }),
    );
    expect(event.providerRef).toBe("sub_2");
  });

  it("turns a paid invoice into a renewal with a period end", () => {
    const end = 1_800_000_000;
    const event = normalize(
      stripeEvent("invoice.paid", {
        subscription: "sub_3",
        lines: { data: [{ period: { end } }] },
      }),
    );
    expect(event.type).toBe("subscription_activated");
    expect(event.currentPeriodEnd?.getTime()).toBe(end * 1000);
  });

  // A plan change is only ever reported to us this way: Stripe snapshots the
  // subscription's metadata onto the invoice it finalizes, so the paid invoice
  // names the plan the money was taken for. Drop this and an upgrade the
  // customer paid for never reaches their entitlements.
  it("carries the plan a paid invoice was raised for", () => {
    const event = normalize(
      stripeEvent("invoice.paid", {
        subscription: "sub_9",
        subscription_details: { metadata: { planKey: "scale" } },
      }),
    );
    expect(event.planKey).toBe("scale");
  });

  // Seats reach us the way the plan does, off the metadata the invoice
  // snapshots — and not off the line items, because a proration invoice has
  // several lines in no promised order, so the quantity on the first of them
  // may be the one being credited rather than the one being charged.
  it("carries the seat count a paid invoice was billed for", () => {
    const event = normalize(
      stripeEvent("invoice.paid", {
        subscription: "sub_10",
        subscription_details: { metadata: { planKey: "scale", seats: "6" } },
      }),
    );
    expect(event.seats).toBe(6);
  });

  it("reports no seat count rather than a nonsense one when the metadata has none", () => {
    expect(
      normalize(
        stripeEvent("invoice.paid", {
          subscription: "sub_11",
          subscription_details: { metadata: { planKey: "pro" } },
        }),
      ).seats,
    ).toBeUndefined();
    expect(
      normalize(
        stripeEvent("invoice.paid", {
          subscription: "sub_12",
          subscription_details: { metadata: { seats: "lots" } },
        }),
      ).seats,
    ).toBeUndefined();
  });

  it("maps a failed invoice to payment_failed", () => {
    expect(normalize(stripeEvent("invoice.payment_failed", { subscription: "sub_4" }))).toMatchObject(
      { type: "payment_failed", providerRef: "sub_4" },
    );
  });

  it("maps a deleted subscription to cancelled", () => {
    expect(
      normalize(stripeEvent("customer.subscription.deleted", { id: "sub_5" })),
    ).toMatchObject({ type: "subscription_canceled", providerRef: "sub_5" });
  });

  // The customer id reaches us on webhooks and nowhere else, so every event
  // that carries one has to surface it — miss one and a tenant whose only
  // event was a renewal or a failed payment can never open the portal.
  it("carries the customer id on renewals and failed payments too", () => {
    expect(
      normalize(stripeEvent("invoice.paid", { subscription: "sub_6", customer: "cus_6" }))
        .customerRef,
    ).toBe("cus_6");
    expect(
      normalize(
        stripeEvent("invoice.payment_failed", { subscription: "sub_7", customer: "cus_7" }),
      ).customerRef,
    ).toBe("cus_7");
    expect(
      normalize(stripeEvent("customer.subscription.deleted", { id: "sub_8", customer: "cus_8" }))
        .customerRef,
    ).toBe("cus_8");
  });

  it("marks anything it does not handle as unknown rather than guessing", () => {
    expect(normalize(stripeEvent("customer.created", { id: "cus_1" })).type).toBe("unknown");
  });
});

describe("stripe's backward window", () => {
  it("drops the row read only to find out whether one is in front", () => {
    // Four rows came back for a window of three. The extra is the newest of
    // them — Stripe lists newest first whichever way it was paged — so the
    // three immediately in front of the cursor are what is left.
    expect(windowBefore(["d", "c", "b", "a"], 3)).toEqual({
      window: ["c", "b", "a"],
      hasNewer: true,
    });
  });

  it("is the top of the archive when the extra row does not arrive", () => {
    // Everything in front of the cursor fitted, so there is nothing above it
    // and no link back. Offering one here is a window with nothing in it,
    // which is the one thing a backward read can get wrong without the
    // reader being able to tell it from an archive that had lost its head.
    expect(windowBefore(["b", "a"], 3)).toEqual({ window: ["b", "a"], hasNewer: false });
    // Exactly full and no further: still the top, because the row that would
    // have proved otherwise was asked for and did not come.
    expect(windowBefore(["c", "b", "a"], 3)).toEqual({
      window: ["c", "b", "a"],
      hasNewer: false,
    });
  });
});
