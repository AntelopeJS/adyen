import assert from "node:assert/strict";
import {
  CancelPayment,
  type CheckoutSession,
  GetCheckoutSession,
  GetPayment,
  InvalidPaymentStateError,
  RefundPayment,
  VerifyWebhook,
} from "@antelopejs/interface-payment";

import { NotificationBody, type NotificationFacts } from "./standin/webhooks";
import { CARDS, HMAC_KEY, MERCHANT_ACCOUNT } from "./constants";
import {
  CallsAbout,
  EventFor,
  Events,
  OpenSession,
  PartsOf,
  RequireStandIn,
  SUITE_TIMEOUT,
  SessionReaches,
  WaitFor,
  key,
} from "./support";

function deliver(
  { id }: CheckoutSession,
  facts: Pick<NotificationFacts, "amount" | "eventCode" | "pspReference">,
) {
  const body = NotificationBody(
    {
      merchantAccountCode: MERCHANT_ACCOUNT,
      merchantReference: `suite-${id}`,
      isSuccess: true,
      ...facts,
    },
    HMAC_KEY,
  );
  return VerifyWebhook({ body: Buffer.from(body), headers: {} });
}

describe("[adyen] payments in several parts", function () {
  this.timeout(SUITE_TIMEOUT);

  it("counts a page paid in several parts as paid once the parts cover the price", async function () {
    const standIn = RequireStandIn(this);
    const { id, redirectUrl } = await OpenSession();
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved, 1000);
    await standIn.webhooks.idle();
    const open = await GetCheckoutSession(id);
    assert.equal(open.status, "requires_action");
    assert.equal(open.payment, undefined);
    assert.ok(!Events.some((event) => event.payment?.id === id));

    standIn.platform.payHostedPage(redirectUrl, CARDS.approved);
    const { payment } = await EventFor("payment.succeeded", id);
    assert.equal(payment?.amountCaptured.value, 2500);
    await standIn.webhooks.idle();
    assert.equal(Events.filter((event) => event.payment?.id === id).length, 1);
  });

  it("holds an authorize-only page paid in several parts as authorized", async function () {
    const standIn = RequireStandIn(this);
    const { id, redirectUrl } = await OpenSession({ authorizeOnly: true });
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved, 1000);
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved);
    const { payment } = await EventFor("payment.authorized", id);
    assert.equal(payment?.status, "authorized");
    assert.equal(payment.amountCaptured.value, 0);
  });

  it("takes one payment for the whole price after the payer gives up an order", async function () {
    const standIn = RequireStandIn(this);
    const { id, redirectUrl } = await OpenSession();
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved, 1000);
    standIn.platform.cancelOrder(redirectUrl);
    await standIn.webhooks.idle();
    assert.equal((await GetCheckoutSession(id)).status, "requires_action");
    assert.ok(!Events.some((event) => event.payment?.id === id));

    standIn.platform.payHostedPage(redirectUrl, CARDS.approved);
    await SessionReaches(id, "succeeded");
    await RefundPayment({ payment: id }, key());
    const { refund } = await EventFor("refund.succeeded", id);
    assert.equal(refund?.amount.value, 2500);
  });

  it("refuses to refund a payment made in several parts, and counts the refund of each part", async function () {
    const standIn = RequireStandIn(this);
    const { id, redirectUrl } = await OpenSession();
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved, 1000);
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved);
    await SessionReaches(id, "succeeded");
    await assert.rejects(
      () => RefundPayment({ payment: id }, key()),
      InvalidPaymentStateError,
    );
    assert.equal(CallsAbout(standIn, "/refunds", id).length, 0);

    for (const part of PartsOf(standIn, id)) {
      standIn.platform.report("REFUND", part.pspReference);
    }
    await WaitFor(
      () => GetPayment(id),
      ({ amountRefunded }) => amountRefunded.value === 2500,
      "both parts are refunded",
    );
  });

  it("returns every part of a payment made in parts after it was canceled", async function () {
    const standIn = RequireStandIn(this);
    const { id, redirectUrl } = await OpenSession();
    await CancelPayment(id, key());
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved, 1000);
    await standIn.webhooks.idle();
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved);
    await standIn.webhooks.idle();
    const refunded = PartsOf(standIn, id).map((part) => part.refunded);
    assert.deepEqual(refunded, [1000, 1500]);
    assert.equal((await GetPayment(id)).status, "canceled");
  });

  it("returns every part of a payment canceled just before Adyen closes its order", async function () {
    const standIn = RequireStandIn(this);
    const { id, redirectUrl } = await OpenSession();
    const release = standIn.webhooks.hold("ORDER_CLOSED");
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved, 1000);
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved);
    await WaitFor(
      () =>
        standIn.webhooks.delivered.filter(({ facts }) =>
          facts.merchantReference.endsWith(id),
        ),
      ({ length }) => length === 3,
      "the order opens and both parts are reported",
    );
    await CancelPayment(id, key()).finally(release);
    await standIn.webhooks.idle();
    const refunded = PartsOf(standIn, id).map((part) => part.refunded);
    assert.deepEqual(refunded, [1000, 1500]);
    assert.equal((await GetPayment(id)).status, "canceled");
  });
});

describe("[adyen] authorized amounts", function () {
  this.timeout(SUITE_TIMEOUT);

  beforeEach(function () {
    RequireStandIn(this);
  });

  const AMOUNTS = [
    { price: 2500, value: 2499, currency: "EUR", event: undefined },
    { price: 2500, value: 2500, currency: "USD", event: undefined },
    { price: 2500, value: 2600, currency: "EUR", event: "payment.succeeded" },
    { price: 0, value: 0, currency: "EUR", event: "payment.succeeded" },
  ] as const;

  for (const { price, value, currency, event } of AMOUNTS) {
    it(`reports ${event ?? "nothing"} for ${value} ${currency} on a price of ${price} EUR`, async () => {
      const session = await OpenSession({
        amount: { value: price, currency: "EUR" },
      });
      const reported = await deliver(session, {
        eventCode: "AUTHORISATION",
        pspReference: "SUITE00000000003",
        amount: { value, currency },
      });
      assert.equal(reported?.type, event);
      const { status } = await GetCheckoutSession(session.id);
      assert.equal(status, event ? "succeeded" : "requires_action");
    });
  }

  it("keeps a payment paid when its parts are reported after their order", async () => {
    const session = await OpenSession();
    const closed = await deliver(session, {
      eventCode: "ORDER_CLOSED",
      pspReference: "SUITE00000000004",
      amount: { value: 2500, currency: "EUR" },
    });
    assert.equal(closed?.type, "payment.succeeded");
    const part = await deliver(session, {
      eventCode: "AUTHORISATION",
      pspReference: "SUITE00000000005",
      amount: { value: 1000, currency: "EUR" },
    });
    assert.equal(part, undefined);
    const paid = await GetCheckoutSession(session.id);
    assert.equal(paid.status, "succeeded");
    assert.equal(paid.payment, session.id);
  });
});
