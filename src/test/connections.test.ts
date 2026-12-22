import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  CreateCustomer,
  CreatePayment,
  ListPaymentMethods,
} from "@antelopejs/interface-payment";

import { CARDS, ComponentState } from "./constants";
import {
  CallsAbout,
  Charge,
  RequireStandIn,
  SUITE_TIMEOUT,
  key,
  reference,
} from "./support";

const TIMEOUT_MS = 1500;
const MARGIN_MS = 1000;
const PAST_FETCH_IDLE_MS = 5500;
const SEQUENTIAL = 20;
const CONCURRENT = 8;

describe("[adyen] connections", function () {
  this.timeout(SUITE_TIMEOUT);

  it("sends calls that follow each other over one connection", async function () {
    const standIn = RequireStandIn(this);
    const customer = await CreateCustomer({}, key());
    const before = standIn.server.connections;
    for (let call = 0; call < SEQUENTIAL; call += 1) {
      await ListPaymentMethods(customer.id);
    }
    const opened = standIn.server.connections - before;
    assert.ok(opened <= 1, `${SEQUENTIAL} calls opened ${opened} connections`);
  });

  it("opens one connection per call in flight, and keeps them for the next calls", async function () {
    const standIn = RequireStandIn(this);
    const customer = await CreateCustomer({}, key());
    const before = standIn.server.connections;
    const burst = () =>
      Promise.all(
        Array.from({ length: CONCURRENT }, () =>
          ListPaymentMethods(customer.id),
        ),
      );
    for (let round = 0; round < 5; round += 1) await burst();
    const opened = standIn.server.connections - before;
    assert.ok(opened <= CONCURRENT, `opened ${opened} connections`);
  });

  it("keeps its connection through a quiet period", async function () {
    const standIn = RequireStandIn(this);
    const customer = await CreateCustomer({}, key());
    await ListPaymentMethods(customer.id);
    const before = standIn.server.connections;
    await delay(PAST_FETCH_IDLE_MS);
    await ListPaymentMethods(customer.id);
    assert.equal(standIn.server.connections, before);
  });

  for (const kind of ["hang", "trickle"] as const) {
    it(`gives up once timeoutMs has passed on an API that ${kind}s`, async function () {
      const standIn = RequireStandIn(this);
      standIn.server.injectFault({ kind });
      const start = Date.now();
      await assert.rejects(() => Charge(), { providerCode: "unreachable" });
      const elapsed = Date.now() - start;
      assert.ok(elapsed < TIMEOUT_MS + MARGIN_MS, `it took ${elapsed} ms`);
      assert.equal((await Charge()).status, "succeeded");
    });
  }

  it("gives up within timeoutMs on an API that keeps failing, retries included", async function () {
    const standIn = RequireStandIn(this);
    const reply = {
      status: 503,
      isTransient: true,
      body: { errorCode: "703" },
    };
    standIn.server.injectFault({ kind: "reply", reply }, 10);
    const start = Date.now();
    try {
      await assert.rejects(() => Charge(), { providerCode: "703" });
    } finally {
      standIn.server.clearFaults();
    }
    const elapsed = Date.now() - start;
    assert.ok(elapsed < TIMEOUT_MS + MARGIN_MS, `it took ${elapsed} ms`);
  });

  it("tries again after an error Adyen marks transient", async function () {
    const standIn = RequireStandIn(this);
    const reply = {
      status: 422,
      isTransient: true,
      body: { errorCode: "704" },
    };
    standIn.server.injectFault({ kind: "reply", reply });
    assert.equal((await Charge()).status, "succeeded");
  });

  it("does not try again after any other error", async function () {
    const standIn = RequireStandIn(this);
    const ownReference = reference();
    const reply = { status: 500, body: { errorCode: "905" } };
    standIn.server.injectFault({ kind: "reply", reply });
    await assert.rejects(() => Charge({ reference: ownReference }), {
      providerCode: "905",
    });
    assert.ok(
      !standIn.server.calls.some(({ body }) =>
        JSON.stringify(body).includes(ownReference),
      ),
      "a second attempt would have reached the stand-in",
    );
  });

  it("charges once when two calls race with one idempotency key", async function () {
    const standIn = RequireStandIn(this);
    standIn.server.latencyMs = 100;
    const request = {
      amount: { value: 2500, currency: "EUR" },
      reference: reference(),
      paymentMethod: ComponentState(CARDS.approved),
      offSession: true,
    };
    const idempotencyKey = key();
    try {
      const [first, second] = await Promise.all([
        CreatePayment(request, idempotencyKey),
        CreatePayment(request, idempotencyKey),
      ]);
      assert.equal(first.id, second.id);
      const calls = CallsAbout(standIn, "/payments", first.id);
      assert.equal(calls.filter(({ isReplay }) => !isReplay).length, 1);
    } finally {
      standIn.server.latencyMs = 0;
    }
  });
});
