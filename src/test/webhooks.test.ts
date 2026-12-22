import assert from "node:assert/strict";
import {
  CancelPayment,
  CreateCheckoutSession,
  GetPayment,
  GetRefund,
  type Payment,
  RefundPayment,
  VerifyWebhook,
  WebhookVerificationError,
} from "@antelopejs/interface-payment";

import type { StandIn } from "./standin";
import { NotificationBody, type NotificationFacts } from "./standin/webhooks";
import {
  CARDS,
  ComponentState,
  HMAC_KEY,
  MERCHANT_ACCOUNT,
  RETIRED_HMAC_KEY,
  SECONDARY,
  SECONDARY_HMAC_KEY,
  SECONDARY_MERCHANT_ACCOUNT,
} from "./constants";
import {
  CallsAbout,
  Charge,
  EventFor,
  RETURN_URL,
  RequireStandIn,
  SUITE_TIMEOUT,
  Settled,
  WaitFor,
  key,
  reference,
} from "./support";

function deliver(body: string, provider?: string) {
  return VerifyWebhook({ body: Buffer.from(body), headers: {} }, provider);
}

function factsAbout(
  payment: Payment,
  overrides: Partial<NotificationFacts>,
): NotificationFacts {
  return {
    eventCode: "AUTHORISATION",
    merchantAccountCode: MERCHANT_ACCOUNT,
    merchantReference: `${payment.reference}-${payment.id}`,
    pspReference: "SUITE00000000001",
    amount: payment.amount,
    isSuccess: true,
    ...overrides,
  };
}

async function deliveredBody(
  standIn: StandIn,
  eventCode: string,
  payment: string,
): Promise<string> {
  const find = () =>
    standIn.webhooks.delivered.find(
      ({ facts }) =>
        facts.eventCode === eventCode &&
        facts.merchantReference.endsWith(payment),
    );
  const found = await WaitFor(find, Boolean, `${eventCode} for ${payment}`);
  assert.ok(found);
  return found.body;
}

describe("[adyen] webhook signatures", function () {
  this.timeout(SUITE_TIMEOUT);

  beforeEach(function () {
    RequireStandIn(this);
  });

  it("verifies what Adyen's own library signs, whatever the caller's reference holds", async () => {
    const own = `${reference()}: déjà vu`;
    const payment = await Charge({ reference: own });
    const event = await EventFor("payment.succeeded", payment.id);
    assert.equal(event.payment?.reference, own);
  });

  it("refuses a delivery signed with another key, another account's included", async () => {
    const payment = await Charge({ authorizeOnly: true });
    const facts = factsAbout(payment, {});
    await assert.rejects(
      () => deliver(NotificationBody(facts, "44".repeat(32))),
      WebhookVerificationError,
    );
    await assert.rejects(
      () => deliver(NotificationBody(facts, SECONDARY_HMAC_KEY)),
      WebhookVerificationError,
    );
  });

  it("accepts the key a webhook is being rotated from", async () => {
    const payment = await Charge({ authorizeOnly: true }, SECONDARY);
    const facts = factsAbout(payment, {
      merchantAccountCode: SECONDARY_MERCHANT_ACCOUNT,
    });
    for (const hmacKey of [SECONDARY_HMAC_KEY, RETIRED_HMAC_KEY]) {
      const event = await deliver(NotificationBody(facts, hmacKey), SECONDARY);
      assert.equal(event?.type, "payment.authorized");
    }
  });

  const CHANGES: [string, string, string][] = [
    ["the amount", '"value":2500', '"value":1'],
    ["the currency", '"currency":"EUR"', '"currency":"USD"'],
    ["the outcome", '"success":"false"', '"success":"true"'],
    ["the event", '"eventCode":"CAPTURE"', '"eventCode":"REFUND"'],
    ["the payment", '"originalReference":"SUITE', '"originalReference":"OTHER'],
    ["the reference", '"merchantReference":"', '"merchantReference":"x'],
    ["the merchant", '"merchantAccountCode":"', '"merchantAccountCode":"x'],
  ];

  for (const [field, signed, changed] of CHANGES) {
    it(`refuses a delivery with ${field} changed after it was signed`, async () => {
      const payment = await Charge({ authorizeOnly: true });
      const facts = factsAbout(payment, {
        eventCode: "CAPTURE",
        originalReference: "SUITE00000000002",
        isSuccess: false,
        reason: "Insufficient balance on payment",
      });
      const body = NotificationBody(facts, HMAC_KEY);
      assert.equal(body.split(signed).length, 2, "the change must apply once");
      await assert.rejects(
        () => deliver(body.replace(signed, changed)),
        WebhookVerificationError,
      );
      assert.equal((await GetPayment(payment.id)).status, "authorized");
    });
  }

  it("refuses fields shifted across the colons the signature joins them with", async () => {
    const payment = await Charge({ authorizeOnly: true });
    const facts = factsAbout(payment, {
      merchantReference: `x:${payment.reference}-${payment.id}`,
    });
    const body = NotificationBody(facts, HMAC_KEY)
      .replace('"merchantReference":"x:', '"merchantReference":"')
      .replace(`"${MERCHANT_ACCOUNT}"`, `"${MERCHANT_ACCOUNT}:x"`);
    await assert.rejects(() => deliver(body), WebhookVerificationError);
  });

  it("reports nothing Adyen left unsigned", async () => {
    const payment = await Charge({ authorizeOnly: true });
    const facts = factsAbout(payment, {
      eventCode: "NOTIFICATION_OF_CHARGEBACK",
      originalReference: "SUITE00000000002",
      reason: "GENUINE",
    });
    const body = NotificationBody(facts, HMAC_KEY)
      .replace("GENUINE", "FORGED")
      .replace(/"eventDate":"[^"]+"/, '"eventDate":"2001-01-01T00:00:00Z"');
    const event = await deliver(body);
    assert.equal(event?.type, "dispute.opened");
    assert.ok(!JSON.stringify(event).includes("FORGED"));
    assert.ok(event && event.createdAt >= payment.createdAt);
  });
});

describe("[adyen] webhook deliveries", function () {
  this.timeout(SUITE_TIMEOUT);

  it("gives a delivery sent again the same event, and applies it once", async function () {
    const standIn = RequireStandIn(this);
    const { id } = await Charge();
    await Settled(id, "succeeded");
    const refund = await RefundPayment(
      { payment: id, amount: { value: 700, currency: "EUR" } },
      key(),
    );
    const first = await EventFor("refund.succeeded", id);
    assert.equal(first.refund?.id, refund.id);

    const replay = await deliver(await deliveredBody(standIn, "REFUND", id));
    assert.deepEqual(replay, first);
    assert.equal((await GetPayment(id)).amountRefunded.value, 700);
  });

  it("keeps a refund failed when its success arrives after its failure", async function () {
    const standIn = RequireStandIn(this);
    const { id } = await Charge({
      paymentMethod: ComponentState(CARDS.refundFails),
    });
    await Settled(id, "succeeded");
    const refund = await RefundPayment({ payment: id }, key());
    await EventFor("refund.failed", id);
    assert.equal((await GetRefund(refund.id)).status, "failed");

    await deliver(await deliveredBody(standIn, "REFUND", id));
    assert.equal((await GetRefund(refund.id)).status, "failed");
    assert.equal((await GetPayment(id)).amountRefunded.value, 0);
  });

  for (const isEchoed of [false, true]) {
    const named = isEchoed ? "the refund's own reference" : "the payment's";
    it(`settles a refund whose answer was lost, from a webhook with ${named}`, async function () {
      const standIn = RequireStandIn(this);
      const { id } = await Charge();
      await Settled(id, "succeeded");
      const idempotencyKey = key();
      const request = { payment: id, amount: { value: 900, currency: "EUR" } };
      standIn.platform.isModificationReferenceEchoed = isEchoed;
      standIn.server.injectFault({ kind: "answer-lost" }, 3);
      try {
        await assert.rejects(() => RefundPayment(request, idempotencyKey), {
          providerCode: "unreachable",
        });
      } finally {
        standIn.server.clearFaults();
        standIn.platform.isModificationReferenceEchoed = false;
      }
      const event = await EventFor("refund.succeeded", id);
      const replay = await RefundPayment(request, idempotencyKey);
      assert.deepEqual(replay, event.refund);
      assert.equal((await GetPayment(id)).amountRefunded.value, 900);
    });
  }

  it("reports what happens to a payment outside this module", async function () {
    const standIn = RequireStandIn(this);
    const { id } = await Charge();
    await Settled(id, "succeeded");
    const [psp] = [...standIn.platform.payments.values()]
      .filter((payment) => payment.reference.endsWith(id))
      .map(({ pspReference }) => pspReference);

    standIn.platform.report("REFUND", psp, 400);
    const { refund } = await EventFor("refund.succeeded", id);
    assert.equal(refund?.amount.value, 400);
    assert.deepEqual(await GetRefund(refund?.id ?? ""), refund);
    assert.equal((await GetPayment(id)).amountRefunded.value, 400);

    standIn.platform.report("CHARGEBACK", psp);
    const { dispute } = await EventFor("dispute.opened", id);
    assert.equal(dispute?.payment, id);
    assert.equal(dispute?.amount.value, 2500);
  });

  it("reports an authorization Adyen let expire as canceled", async function () {
    const standIn = RequireStandIn(this);
    const { id } = await Charge({ authorizeOnly: true });
    await EventFor("payment.authorized", id);
    const [psp] = [...standIn.platform.payments.values()]
      .filter((payment) => payment.reference.endsWith(id))
      .map(({ pspReference }) => pspReference);
    standIn.platform.report("EXPIRE", psp);
    const event = await EventFor("payment.canceled", id);
    assert.equal(event.payment?.status, "canceled");
  });

  it("acknowledges a genuine delivery about nothing it knows, without an event", async function () {
    RequireStandIn(this);
    const payment = await Charge();
    const deliveries = [
      factsAbout(payment, { eventCode: "REPORT_AVAILABLE" }),
      factsAbout(payment, { merchantReference: "made-elsewhere" }),
    ];
    for (const facts of deliveries) {
      assert.equal(await deliver(NotificationBody(facts, HMAC_KEY)), undefined);
    }
  });

  it("returns the money of a payer who pays after the payment was canceled", async function () {
    const standIn = RequireStandIn(this);
    const session = await CreateCheckoutSession(
      {
        amount: { value: 2500, currency: "EUR" },
        reference: reference(),
        successUrl: RETURN_URL,
        cancelUrl: RETURN_URL,
      },
      key(),
    );
    const canceled = await CancelPayment(session.id, key());
    assert.equal(canceled.status, "canceled");

    standIn.platform.payHostedPage(session.redirectUrl, CARDS.approved);
    await WaitFor(
      () => CallsAbout(standIn, "/reversals", session.id),
      (calls) => calls.length === 1,
      "the late payment is reversed",
    );
    const late = [...standIn.platform.payments.values()].find((payment) =>
      payment.reference.endsWith(session.id),
    );
    assert.equal(late?.refunded, 2500);
    assert.equal((await GetPayment(session.id)).status, "canceled");
  });
});
