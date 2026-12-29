import assert from "node:assert/strict";
import {
  CapturePayment,
  CreatePayment,
  GetPayment,
  GetRefund,
  InvalidPaymentStateError,
  RefundPayment,
  type RefundStatus,
} from "@antelopejs/interface-payment";

import { CurrentStandIn, type StandIn } from "./standin";
import { CARDS, ComponentState } from "./constants";
import {
  CallsAbout,
  Charge,
  Events,
  RequireStandIn,
  SUITE_TIMEOUT,
  Settled,
  WaitFor,
  key,
  reference,
} from "./support";

const EUR = "EUR";

function chargesMade(standIn: StandIn, ownReference: string): number {
  return [...standIn.platform.payments.values()].filter((payment) =>
    payment.reference.startsWith(ownReference),
  ).length;
}

function refundReaches(id: string, status: RefundStatus) {
  return WaitFor(
    () => GetRefund(id),
    (refund) => refund.status === status,
    `refund ${id} reaches ${status}`,
  );
}

describe("[adyen] idempotency", function () {
  this.timeout(SUITE_TIMEOUT);

  it("repeats a request whose answer was lost under the same key, and charges once", async function () {
    const standIn = RequireStandIn(this);
    const ownReference = reference();
    standIn.server.injectFault({ kind: "answer-lost" });

    const payment = await Charge({ reference: ownReference });

    const calls = CallsAbout(standIn, "/payments", payment.id);
    assert.deepEqual(
      calls.map(({ isReplay }) => isReplay),
      [false, true],
    );
    assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey);
    assert.equal(chargesMade(standIn, ownReference), 1);
  });

  it("completes, on a replayed key, a charge whose answer and webhook both never came", async function () {
    const standIn = RequireStandIn(this);
    const release = standIn.webhooks.hold();
    const idempotencyKey = key();
    const request = {
      amount: { value: 2500, currency: EUR },
      reference: reference(),
      paymentMethod: ComponentState(CARDS.approved),
      offSession: true,
    };
    try {
      standIn.server.injectFault({ kind: "answer-lost" }, 3);
      await assert.rejects(() => CreatePayment(request, idempotencyKey), {
        name: "PaymentError",
        providerCode: "unreachable",
      });
      standIn.server.clearFaults();

      const payment = await CreatePayment(request, idempotencyKey);
      assert.equal(payment.status, "succeeded");
      assert.equal(chargesMade(standIn, request.reference), 1);
    } finally {
      standIn.server.clearFaults();
      release();
    }
  });

  it("refuses a key already used for another amount", async () => {
    const idempotencyKey = key();
    const request = {
      reference: reference(),
      paymentMethod: ComponentState(CARDS.approved),
      offSession: true,
    };
    await CreatePayment(
      { ...request, amount: { value: 2500, currency: EUR } },
      idempotencyKey,
    );
    await assert.rejects(
      () =>
        CreatePayment(
          { ...request, amount: { value: 2600, currency: EUR } },
          idempotencyKey,
        ),
      { providerCode: "idempotency_key_reused" },
    );
  });
});

describe("[adyen] declines", function () {
  this.timeout(SUITE_TIMEOUT);

  const DECLINES = [
    { card: "declined", code: "declined", providerCode: "2" },
    { card: "expired", code: "expired_card", providerCode: "6" },
    {
      card: "withoutBalance",
      code: "insufficient_funds",
      providerCode: "12",
    },
  ] as const;

  for (const { card, code, providerCode } of DECLINES) {
    it(`reports refusal ${providerCode} as ${code}, and keeps it once the webhook is in`, async () => {
      const payment = await Charge({
        paymentMethod: ComponentState(CARDS[card]),
      });
      assert.equal(payment.status, "failed");
      assert.equal(payment.failure?.code, code);
      assert.equal(payment.failure?.providerCode, providerCode);

      await CurrentStandIn()?.webhooks.idle();
      const read = await GetPayment(payment.id);
      assert.deepEqual(read.failure, payment.failure);
    });
  }

  it("reports why when the webhook, which cannot say, overtakes the answer", async function () {
    const standIn = RequireStandIn(this);
    standIn.server.latencyMs = 200;
    try {
      const payment = await Charge({
        paymentMethod: ComponentState(CARDS.withoutBalance),
      });
      assert.ok(Events.some((event) => event.payment?.id === payment.id));
      assert.equal(payment.failure?.code, "insufficient_funds");
    } finally {
      standIn.server.latencyMs = 0;
    }
  });
});

describe("[adyen] captures and refunds", function () {
  this.timeout(SUITE_TIMEOUT);

  it("captures part of an authorization, and refunds no more than that part", async () => {
    const { id } = await Charge({ authorizeOnly: true });
    const captured = await CapturePayment(id, key(), {
      value: 1000,
      currency: EUR,
    });
    assert.equal(captured.status, "succeeded");
    assert.equal(captured.amount.value, 2500);
    assert.equal(captured.amountCaptured.value, 1000);

    await assert.rejects(
      () => CapturePayment(id, key(), { value: 500, currency: EUR }),
      InvalidPaymentStateError,
    );
    await assert.rejects(
      () =>
        RefundPayment(
          { payment: id, amount: { value: 1001, currency: EUR } },
          key(),
        ),
      InvalidPaymentStateError,
    );
    const refund = await RefundPayment({ payment: id }, key());
    assert.equal(refund.amount.value, 1000);
  });

  it("refuses to capture more than was authorized, and leaves the hold in place", async () => {
    const { id } = await Charge({ authorizeOnly: true });
    await assert.rejects(
      () => CapturePayment(id, key(), { value: 2501, currency: EUR }),
      InvalidPaymentStateError,
    );
    const standIn = CurrentStandIn();
    if (standIn) assert.deepEqual(CallsAbout(standIn, "/captures", id), []);
    assert.equal((await GetPayment(id)).status, "authorized");
  });

  it("captures once when a capture's key is replayed", async function () {
    const standIn = RequireStandIn(this);
    const { id } = await Charge({ authorizeOnly: true });
    const idempotencyKey = key();
    const amount = { value: 1000, currency: EUR };
    const first = await CapturePayment(id, idempotencyKey, amount);
    const replay = await CapturePayment(id, idempotencyKey, amount);
    assert.deepEqual(replay, first);
    assert.equal(CallsAbout(standIn, "/captures", id).length, 1);
  });

  it("refuses a capture or refund key already used for another amount", async () => {
    const { id } = await Charge({ authorizeOnly: true });
    const isReused = { providerCode: "idempotency_key_reused" };
    const captureKey = key();
    const capture = (value: number) =>
      CapturePayment(id, captureKey, { value, currency: EUR });
    await capture(1000);
    await assert.rejects(() => capture(2000), isReused);

    const refundKey = key();
    const refund = (value: number) =>
      RefundPayment(
        { payment: id, amount: { value, currency: EUR } },
        refundKey,
      );
    const { id: made } = await refund(700);
    await assert.rejects(() => refund(900), isReused);
    assert.equal((await refund(700)).id, made);
  });

  it("adds up partial refunds, and lets two at once take the last of a payment only once", async () => {
    const { id } = await Charge();
    await Settled(id, "succeeded");
    const part = (value: number) =>
      RefundPayment({ payment: id, amount: { value, currency: EUR } }, key());
    const first = await part(700);
    const second = await part(800);
    await refundReaches(first.id, "succeeded");
    await refundReaches(second.id, "succeeded");
    assert.equal((await GetPayment(id)).amountRefunded.value, 1500);

    const last = await Promise.allSettled([part(1000), part(1000)]);
    const refused = last.filter((each) => each.status === "rejected");
    assert.equal(refused.length, 1, "only 1000 was left to refund");
    assert.equal(refused[0].reason.name, "InvalidPaymentStateError");
  });

  for (const authorizeOnly of [false, true]) {
    const captured = authorizeOnly ? "a requested" : "an automatic";
    it(`fails a payment once the scheme rejects ${captured} capture`, async function () {
      const standIn = RequireStandIn(this);
      const { id } = await Charge({
        authorizeOnly,
        paymentMethod: ComponentState(CARDS.captureFails),
      });
      if (authorizeOnly) await CapturePayment(id, key());
      await standIn.webhooks.idle();
      const failed = await GetPayment(id);
      assert.equal(failed.status, "failed");
      assert.equal(failed.failure?.providerCode, "CAPTURE_FAILED");
      assert.equal(failed.amountCaptured.value, 0);
    });
  }

  it("gives back what a refund the scheme rejected had taken", async function () {
    RequireStandIn(this);
    const { id } = await Charge({
      paymentMethod: ComponentState(CARDS.refundFails),
    });
    await Settled(id, "succeeded");
    const refund = await RefundPayment({ payment: id }, key());
    const failed = await refundReaches(refund.id, "failed");
    assert.equal(failed.failure?.providerCode, "REFUND_FAILED");
    assert.equal((await GetPayment(id)).amountRefunded.value, 0);
    const again = await RefundPayment({ payment: id }, key());
    assert.equal(again.amount.value, 2500);
  });
});

describe("[adyen] currencies", function () {
  this.timeout(SUITE_TIMEOUT);

  const AMOUNTS = [
    { currency: "JPY", value: 2500, atAdyen: 2500, decimals: "no decimals" },
    { currency: "KWD", value: 12_345, atAdyen: 12_345, decimals: "three" },
    {
      currency: "ISK",
      value: 2500,
      atAdyen: 250_000,
      decimals: "two at Adyen",
    },
    {
      currency: "IDR",
      value: 250_000,
      atAdyen: 2500,
      decimals: "none at Adyen",
    },
  ];

  for (const { currency, value, atAdyen, decimals } of AMOUNTS) {
    it(`charges and refunds ${currency} (${decimals}) for the amount asked`, async function () {
      const standIn = RequireStandIn(this);
      const amount = { value, currency };
      const { id } = await Charge({ amount });
      const paid = await Settled(id, "succeeded");
      assert.deepEqual(paid.amountCaptured, amount);
      const [charge] = CallsAbout(standIn, "/payments", id);
      assert.deepEqual(charge.body.amount, { value: atAdyen, currency });

      const refund = await RefundPayment({ payment: id }, key());
      await refundReaches(refund.id, "succeeded");
      const [sent] = CallsAbout(standIn, "/refunds", id);
      assert.deepEqual(sent.body.amount, { value: atAdyen, currency });
      assert.deepEqual((await GetPayment(id)).amountRefunded, amount);
    });
  }

  it("refuses a refund Adyen cannot express, and reserves nothing for it", async () => {
    const { id } = await Charge({
      amount: { value: 250_000, currency: "IDR" },
    });
    await Settled(id, "succeeded");
    const inexpressible = { value: 50, currency: "IDR" };
    await assert.rejects(
      () => RefundPayment({ payment: id, amount: inexpressible }, key()),
      { providerCode: "invalid_amount" },
    );
    const refund = await RefundPayment({ payment: id }, key());
    assert.equal(refund.amount.value, 250_000);
  });

  it("refuses an amount Adyen cannot express instead of rounding it", async function () {
    const standIn = RequireStandIn(this);
    const before = standIn.server.calls.length;
    await assert.rejects(
      () => Charge({ amount: { value: 250_050, currency: "IDR" } }),
      { providerCode: "invalid_amount" },
    );
    assert.equal(standIn.server.calls.length, before);
  });
});
