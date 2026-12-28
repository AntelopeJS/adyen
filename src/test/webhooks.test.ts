import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  CancelPayment,
  CapturePayment,
  CreateCheckoutSession,
  GetPayment,
  GetRefund,
  type Payment,
  RefundPayment,
  VerifyWebhook,
  WebhookVerificationError,
} from "@antelopejs/interface-payment";
import { Logging } from "@antelopejs/interface-core/logging";
import eventLog, {
  type Log,
} from "@antelopejs/interface-core/logging/listener";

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
  OpenSession,
  PartsOf,
  RETURN_URL,
  RequireStandIn,
  SUITE_TIMEOUT,
  Settled,
  WaitFor,
  key,
  reference,
} from "./support";

const IN_FLIGHT_MS = 400;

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

describe("[adyen] webhooks that overtake an answer", function () {
  this.timeout(SUITE_TIMEOUT);

  it("keeps a refund made elsewhere apart from one of the same amount in flight", async function () {
    const standIn = RequireStandIn(this);
    const payment = await Charge();
    await standIn.webhooks.idle();
    const amount = { value: 700, currency: "EUR" };
    const release = standIn.webhooks.hold();
    standIn.server.latencyMs = IN_FLIGHT_MS;
    try {
      const own = RefundPayment({ payment: payment.id, amount }, key());
      await delay(IN_FLIGHT_MS / 2);
      const elsewhere = factsAbout(payment, { eventCode: "REFUND", amount });
      await deliver(NotificationBody(elsewhere, HMAC_KEY));
      const { id } = await own;
      assert.equal((await GetRefund(id)).status, "pending");
      release();
      await standIn.webhooks.idle();
      assert.equal((await GetRefund(id)).status, "succeeded");
      assert.equal((await GetPayment(payment.id)).amountRefunded.value, 1400);
    } finally {
      standIn.server.latencyMs = 0;
      release();
    }
  });

  it("gives each of two equal refunds its own outcome when the webhooks come first", async function () {
    const standIn = RequireStandIn(this);
    const payment = await Charge();
    await standIn.webhooks.idle();
    const amount = { value: 700, currency: "EUR" };
    const refund = (pspReference: string) => {
      const body = { pspReference, status: "received" };
      const reply = { status: 201, body };
      standIn.server.injectFault({ kind: "reply", reply });
      return RefundPayment({ payment: payment.id, amount }, key());
    };
    standIn.server.latencyMs = IN_FLIGHT_MS;
    try {
      const first = refund("SUITE00000000011");
      await delay(IN_FLIGHT_MS / 4);
      const second = refund("SUITE00000000012");
      await delay(IN_FLIGHT_MS / 4);
      for (const [pspReference, isSuccess] of [
        ["SUITE00000000012", true],
        ["SUITE00000000011", false],
      ] as const) {
        const facts = factsAbout(payment, {
          eventCode: "REFUND",
          amount,
          pspReference,
          isSuccess,
        });
        await deliver(NotificationBody(facts, HMAC_KEY));
      }
      const [refused, made] = await Promise.all([first, second]);
      assert.equal((await GetRefund(refused.id)).status, "failed");
      assert.equal((await GetRefund(made.id)).status, "succeeded");
    } finally {
      standIn.server.latencyMs = 0;
      standIn.server.clearFaults();
    }
  });

  it("counts a partial capture made elsewhere for its own amount", async function () {
    const standIn = RequireStandIn(this);
    const payment = await Charge({ authorizeOnly: true });
    await standIn.webhooks.idle();
    const pspReference = "SUITE00000000013";
    const reply = { status: 201, body: { pspReference, status: "received" } };
    standIn.server.injectFault({ kind: "reply", reply });
    standIn.server.latencyMs = IN_FLIGHT_MS;
    try {
      const own = CapturePayment(payment.id, key()).catch(() => undefined);
      await delay(IN_FLIGHT_MS / 2);
      const amount = { value: 1000, currency: "EUR" };
      const elsewhere = factsAbout(payment, { eventCode: "CAPTURE", amount });
      await deliver(NotificationBody(elsewhere, HMAC_KEY));
      const refusal = factsAbout(payment, {
        eventCode: "CAPTURE",
        pspReference,
        isSuccess: false,
        reason: "Insufficient balance on payment",
      });
      await deliver(NotificationBody(refusal, HMAC_KEY));
      await own;
      const { amountCaptured } = await GetPayment(payment.id);
      assert.equal(amountCaptured.value, 1000);
    } finally {
      standIn.server.latencyMs = 0;
      standIn.server.clearFaults();
    }
  });
});

describe("[adyen] refusals that change nothing", function () {
  this.timeout(SUITE_TIMEOUT);

  it("reports no held funds when a refused cancel or capture follows a capture", async function () {
    RequireStandIn(this);
    const payment = await Charge({ authorizeOnly: true });
    await CapturePayment(payment.id, key());
    for (const eventCode of ["CANCELLATION", "CAPTURE"] as const) {
      const facts = factsAbout(payment, {
        eventCode,
        pspReference: `SUITE-${eventCode}`,
        isSuccess: false,
        reason: "Insufficient balance on payment",
      });
      const event = await deliver(NotificationBody(facts, HMAC_KEY));
      assert.equal(event, undefined, eventCode);
    }
    assert.equal((await GetPayment(payment.id)).status, "succeeded");
  });

  it("reports no failure for a refusal that follows a cancel", async function () {
    RequireStandIn(this);
    const payment = await Charge({
      paymentMethod: ComponentState(CARDS.enrolled),
      offSession: false,
      returnUrl: RETURN_URL,
    });
    await CancelPayment(payment.id, key());
    const facts = factsAbout(payment, { isSuccess: false, reason: "Refused" });
    const event = await deliver(NotificationBody(facts, HMAC_KEY));
    assert.equal(event, undefined);
    assert.equal((await GetPayment(payment.id)).status, "canceled");
  });
});

describe("[adyen] refusals of a pending hosted payment", function () {
  this.timeout(SUITE_TIMEOUT);

  const HOUR_MS = 60 * 60 * 1000;
  const PENDING_ATTEMPT = "SUITE0000PENDING";

  async function pendingOnPage(standIn: StandIn, expiresIn: number) {
    const expiresAt = new Date(Date.now() + expiresIn).toISOString();
    const body = { id: "CS1", url: RETURN_URL, expiresAt };
    const reply = { status: 201, body };
    standIn.server.injectFault({ kind: "reply", reply });
    const { id } = await OpenSession();
    const payment = await GetPayment(id);
    const facts = factsAbout(payment, {
      eventCode: "PENDING",
      pspReference: PENDING_ATTEMPT,
    });
    const event = await deliver(NotificationBody(facts, HMAC_KEY));
    assert.equal(event?.payment?.status, "pending");
    return payment;
  }

  function refuse(payment: Payment, pspReference: string) {
    const facts = factsAbout(payment, {
      pspReference,
      isSuccess: false,
      reason: "Refused",
    });
    return deliver(NotificationBody(facts, HMAC_KEY));
  }

  it("fails the payment once its page has expired, and repeats the event of a repeated delivery", async function () {
    const payment = await pendingOnPage(RequireStandIn(this), -HOUR_MS);
    const event = await refuse(payment, PENDING_ATTEMPT);
    assert.equal(event?.type, "payment.failed");
    assert.equal(event.payment?.status, "failed");
    assert.deepEqual(await refuse(payment, PENDING_ATTEMPT), event);
    assert.equal((await GetPayment(payment.id)).status, "failed");
  });

  const STILL_PAYABLE = [
    { what: "its page is open", expiresIn: HOUR_MS, refused: PENDING_ATTEMPT },
    {
      what: "the refusal is of an earlier attempt",
      expiresIn: -HOUR_MS,
      refused: "SUITE0000EARLIER",
    },
  ];

  for (const { what, expiresIn, refused } of STILL_PAYABLE) {
    it(`leaves the payment pending while ${what}`, async function () {
      const payment = await pendingOnPage(RequireStandIn(this), expiresIn);
      assert.equal(await refuse(payment, refused), undefined);
      assert.equal((await GetPayment(payment.id)).status, "pending");
    });
  }
});

describe("[adyen] late payments of a canceled session", function () {
  this.timeout(SUITE_TIMEOUT);

  it("warns when Adyen refuses to return the money", async function () {
    const standIn = RequireStandIn(this);
    const session = await OpenSession();
    await CancelPayment(session.id, key());
    standIn.platform.payHostedPage(session.redirectUrl, CARDS.approved);
    await standIn.webhooks.idle();
    const [late] = PartsOf(standIn, session.id);

    const warnings: string[] = [];
    const listen = ({ levelId, args }: Log) => {
      if (levelId === Number(Logging.Level.WARN)) warnings.push(args.join(" "));
    };
    eventLog.register(listen);
    try {
      const facts = factsAbout(await GetPayment(session.id), {
        eventCode: "CANCEL_OR_REFUND",
        originalReference: late.pspReference,
        isSuccess: false,
        reason: "Insufficient in-process funds on account",
      });
      const event = await deliver(NotificationBody(facts, HMAC_KEY));
      assert.equal(event, undefined);
    } finally {
      eventLog.unregister(listen);
    }
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(late.pspReference));
    assert.ok(warnings[0].includes(session.id));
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
