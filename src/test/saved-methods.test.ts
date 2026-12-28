import assert from "node:assert/strict";
import {
  CreateCheckoutSession,
  CreateCustomer,
  CreatePayment,
  CustomerNotFoundError,
  DeleteCustomer,
  DetachPaymentMethod,
  GetCustomer,
  GetPayment,
  ListPaymentMethods,
  type Payment,
  type PaymentMethod,
} from "@antelopejs/interface-payment";

import { IsJsonObject, ParseJson } from "../implementations/payment/json";
import {
  CARDS,
  ComponentState,
  MERCHANT_ACCOUNT,
  SECONDARY,
} from "./constants";
import {
  CallsAbout,
  Charge,
  EventFor,
  RETURN_URL,
  RequireStandIn,
  SUITE_TIMEOUT,
  Settled,
  key,
  reference,
} from "./support";

const AMOUNT = { value: 2500, currency: "EUR" };

async function saveCard(
  provider?: string,
): Promise<{ customer: string; method: PaymentMethod }> {
  const customer = await CreateCustomer({ name: "Suite" }, key(), provider);
  await CreatePayment(
    {
      amount: AMOUNT,
      reference: reference(),
      customer: customer.id,
      paymentMethod: ComponentState(CARDS.approved),
      savePaymentMethod: true,
      returnUrl: RETURN_URL,
    },
    key(),
    provider,
  );
  const [method] = await ListPaymentMethods(customer.id, provider);
  assert.ok(method, "the card must be saved");
  return { customer: customer.id, method };
}

function sentReference(payment: Payment): string {
  return `${payment.reference}-${payment.id}`;
}

describe("[adyen] saved methods", function () {
  this.timeout(SUITE_TIMEOUT);

  const MODELS = [
    { provider: undefined, model: "Subscription" },
    { provider: SECONDARY, model: "UnscheduledCardOnFile" },
  ];

  for (const { provider, model } of MODELS) {
    it(`charges a saved card off-session as a ${model} the payer is absent from`, async function () {
      const standIn = RequireStandIn(this);
      const { customer, method } = await saveCard(provider);
      assert.equal(method.card?.last4, "1111");
      assert.equal(method.card?.expiryYear, 2030);

      const charge = await Charge(
        { customer, paymentMethod: method.id },
        provider,
      );
      assert.equal(charge.status, "succeeded");
      assert.equal(charge.paymentMethod, method.id);

      const [{ body }] = CallsAbout(standIn, "/payments", charge.id);
      assert.equal(body.shopperInteraction, "ContAuth");
      assert.equal(body.recurringProcessingModel, model);
      assert.equal(body.shopperReference, customer);
      assert.equal(body.storePaymentMethod, undefined);
      assert.equal(body.authenticationData, undefined);
    });
  }

  it("fails an off-session charge Adyen wants the payer for, instead of waiting for nobody", async function () {
    const standIn = RequireStandIn(this);
    const { customer, method } = await saveCard();
    const action = { type: "redirect", url: "https://issuer.invalid/" };
    standIn.server.injectFault({
      kind: "reply",
      reply: { status: 200, body: { resultCode: "RedirectShopper", action } },
    });
    const charge = await Charge({ customer, paymentMethod: method.id });
    assert.equal(charge.status, "failed");
    assert.equal(charge.failure?.code, "authentication_failed");
    assert.equal(charge.redirectUrl, undefined);

    standIn.platform.closeOffer(MERCHANT_ACCOUNT, sentReference(charge));
    await standIn.webhooks.idle();
    assert.deepEqual(await GetPayment(charge.id), charge);
  });

  for (const resultCode of [
    "ChallengeShopper",
    "IdentifyShopper",
    "PresentToShopper",
  ]) {
    it(`fails an off-session charge answered ${resultCode}, which only a payer could finish`, async function () {
      const standIn = RequireStandIn(this);
      const reply = { status: 200, body: { resultCode } };
      standIn.server.injectFault({ kind: "reply", reply });
      const charge = await Charge();
      assert.equal(charge.status, "failed");
      assert.equal(charge.failure?.code, "authentication_failed");
      assert.equal(charge.failure?.providerCode, resultCode);
    });
  }

  it("refuses to charge one customer's card for another", async function () {
    const standIn = RequireStandIn(this);
    const { method } = await saveCard();
    const other = await CreateCustomer({}, key());
    const before = standIn.server.calls.length;
    await assert.rejects(
      () => Charge({ customer: other.id, paymentMethod: method.id }),
      CustomerNotFoundError,
    );
    assert.equal(standIn.server.calls.length, before);
  });

  it("reports a detached card as missing, when it is charged and when it is detached again", async () => {
    const { customer, method } = await saveCard();
    await DetachPaymentMethod(method.id, key());
    assert.deepEqual(await ListPaymentMethods(customer), []);
    await assert.rejects(
      () => Charge({ customer, paymentMethod: method.id }),
      CustomerNotFoundError,
    );
    await assert.rejects(
      () => DetachPaymentMethod(method.id, key()),
      CustomerNotFoundError,
    );
  });

  it("deletes a customer's cards at Adyen, and leaves the payments readable", async function () {
    const standIn = RequireStandIn(this);
    const { customer, method } = await saveCard();
    const charge = await Charge({ customer, paymentMethod: method.id });
    await DeleteCustomer(customer, key());

    const deletion = standIn.server.calls.at(-1);
    assert.equal(deletion?.method, "DELETE");
    assert.equal(deletion?.status, 204);
    await assert.rejects(() => GetCustomer(customer), CustomerNotFoundError);
    assert.equal((await GetPayment(charge.id)).customer, customer);
  });
});

describe("[adyen] errors about a payer's card", function () {
  this.timeout(SUITE_TIMEOUT);

  const PRIVATE = {
    billingAddress: { street: "payer-secret" },
    riskData: { clientData: "payer-secret" },
  };
  const NEW_CARD = JSON.stringify({
    ...PRIVATE,
    paymentMethod: { type: "scheme", encryptedCardNumber: "payer-secret" },
  });

  function missing(method: string) {
    const message = `No such payment method: ${method}`;
    return { name: "CustomerNotFoundError", message };
  }

  it("names a stored card that is gone by its identifier alone", async () => {
    const { customer, method } = await saveCard();
    await DetachPaymentMethod(method.id, key());
    const storedPaymentMethodId = method.id.split(".").pop();
    const paymentMethod = JSON.stringify({
      ...PRIVATE,
      paymentMethod: { type: "scheme", storedPaymentMethodId },
    });
    await assert.rejects(
      () => Charge({ customer, paymentMethod }),
      missing(method.id),
    );
  });

  for (const status of [404, 422]) {
    it(`leaves a new card out of the error when Adyen answers ${status}`, async function () {
      const standIn = RequireStandIn(this);
      const reply = { status, body: { errorCode: "800" } };
      standIn.server.injectFault({ kind: "reply", reply });
      await assert.rejects(
        () => Charge({ paymentMethod: NEW_CARD }),
        missing("the paymentMethod of this request"),
      );
    });
  }

  const MANGLED = [
    { how: "encoded twice", paymentMethod: JSON.stringify(NEW_CARD) },
    { how: "after a space", paymentMethod: ` ${NEW_CARD}` },
    {
      how: "with the dots of an identifier",
      paymentMethod: ` ${NEW_CARD}.a.b`,
    },
  ];

  for (const { how, paymentMethod } of MANGLED) {
    it(`leaves a state.data sent ${how} out of the error`, async () => {
      await assert.rejects(
        () => Charge({ paymentMethod }),
        missing("the paymentMethod of this request"),
      );
    });
  }
});

describe("[adyen] replays after a customer is deleted", function () {
  this.timeout(SUITE_TIMEOUT);

  it("returns the payment the key made", async () => {
    const customer = await CreateCustomer({}, key());
    const paymentKey = key();
    const request = {
      amount: AMOUNT,
      reference: reference(),
      customer: customer.id,
      paymentMethod: ComponentState(CARDS.approved),
      returnUrl: RETURN_URL,
    };
    const { id } = await CreatePayment(request, paymentKey);
    await DeleteCustomer(customer.id, key());
    assert.equal((await CreatePayment(request, paymentKey)).id, id);
    await assert.rejects(
      () => CreatePayment(request, key()),
      CustomerNotFoundError,
    );
  });

  it("returns the session the key opened", async () => {
    const customer = await CreateCustomer({}, key());
    const sessionKey = key();
    const request = {
      amount: AMOUNT,
      reference: reference(),
      customer: customer.id,
      successUrl: RETURN_URL,
      cancelUrl: RETURN_URL,
    };
    const { id } = await CreateCheckoutSession(request, sessionKey);
    await DeleteCustomer(customer.id, key());
    assert.equal((await CreateCheckoutSession(request, sessionKey)).id, id);
  });
});

describe("[adyen] payer authentication", function () {
  this.timeout(SUITE_TIMEOUT);

  async function redirected() {
    const customer = await CreateCustomer({}, key());
    const payment = await CreatePayment(
      {
        amount: AMOUNT,
        reference: reference(),
        customer: customer.id,
        paymentMethod: ComponentState(CARDS.enrolled),
        savePaymentMethod: true,
        returnUrl: RETURN_URL,
      },
      key(),
    );
    assert.equal(payment.status, "requires_action");
    assert.ok(payment.redirectUrl);
    return { customer: customer.id, id: payment.id, url: payment.redirectUrl };
  }

  it("sends the payer to authenticate, then takes the payment and saves the card", async function () {
    RequireStandIn(this);
    const { customer, id, url } = await redirected();
    assert.deepEqual(await ListPaymentMethods(customer), []);
    await fetch(url);
    const paid = await Settled(id, "succeeded");
    assert.equal(paid.redirectUrl, undefined);
    assert.equal((await ListPaymentMethods(customer)).length, 1);
  });

  it("fails the payment of a payer who does not authenticate, and saves no card", async function () {
    RequireStandIn(this);
    const { customer, id, url } = await redirected();
    await fetch(`${url}?authenticated=false`);
    const event = await EventFor("payment.failed", id);
    assert.equal(event.payment?.status, "failed");
    assert.deepEqual(await ListPaymentMethods(customer), []);
  });

  it("cancels the payment of a payer who never comes back", async function () {
    const standIn = RequireStandIn(this);
    const { id } = await redirected();
    const abandoned = await GetPayment(id);
    assert.equal(abandoned.status, "requires_action");
    standIn.platform.closeOffer(MERCHANT_ACCOUNT, sentReference(abandoned));
    const event = await EventFor("payment.canceled", id);
    assert.equal(event.payment?.status, "canceled");
  });

  it("takes from the payer's browser only what describes the payer", async function () {
    const standIn = RequireStandIn(this);
    const submitted = ParseJson(ComponentState(CARDS.approved));
    assert.ok(IsJsonObject(submitted));
    const state = {
      ...submitted,
      amount: { value: 1, currency: "EUR" },
      merchantAccount: "Attacker",
      captureDelayHours: 600,
      shopperReference: "somebody-else",
    };
    const charge = await Charge({
      paymentMethod: JSON.stringify(state),
      offSession: false,
      returnUrl: RETURN_URL,
    });
    const [{ body }] = CallsAbout(standIn, "/payments", charge.id);
    assert.deepEqual(body.amount, AMOUNT);
    assert.equal(body.merchantAccount, "StandInMerchant");
    assert.equal(body.captureDelayHours, 0);
    assert.equal(body.shopperReference, undefined);
  });

  const INCONSISTENT = [
    { offSession: true, savePaymentMethod: true, customer: "any" },
    { offSession: false, savePaymentMethod: true, returnUrl: RETURN_URL },
    { offSession: false },
    { paymentMethod: undefined },
    { paymentMethod: "{not json" },
  ];

  for (const request of INCONSISTENT) {
    it(`refuses ${JSON.stringify(request)} before calling Adyen`, async function () {
      const standIn = RequireStandIn(this);
      const before = standIn.server.calls.length;
      await assert.rejects(() => Charge(request), { name: "PaymentError" });
      assert.equal(standIn.server.calls.length, before);
    });
  }
});
