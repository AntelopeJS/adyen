import assert from "node:assert/strict";
import { SUBSCRIPTION_METADATA_KEY } from "@antelopejs/interface-subscriptions";
import {
  CreateCustomer,
  CreatePayment,
  GetPayment,
  ListPaymentMethods,
} from "@antelopejs/interface-payment";

import { Subscriptions } from "./probe";
import { CurrentStandIn } from "./standin";
import { CARDS, ComponentState } from "./constants";
import {
  CallsAbout,
  RETURN_URL,
  SUITE_TIMEOUT,
  Settled,
  WaitFor,
  key,
  reference,
} from "./support";

const PERIOD = { value: 1900, currency: "EUR" };
const ANCHOR_DELAY_MS = 2000;
const SECOND_MS = 1000;

function wholeSecondsFromNow(ms: number): number {
  return Math.ceil((Date.now() + ms) / SECOND_MS) * SECOND_MS;
}

async function savedCard(): Promise<{ customer: string; method: string }> {
  const customer = await CreateCustomer({}, key());
  const saving = await CreatePayment(
    {
      amount: PERIOD,
      reference: reference(),
      customer: customer.id,
      paymentMethod: ComponentState(CARDS.approved),
      savePaymentMethod: true,
      returnUrl: RETURN_URL,
    },
    key(),
  );
  await Settled(saving.id, "succeeded");
  const [method] = await ListPaymentMethods(customer.id);
  assert.ok(method, "the saving payment must leave a method on the customer");
  return { customer: customer.id, method: method.id };
}

describe("[adyen] subscriptions from payment-subscriptions", function () {
  this.timeout(SUITE_TIMEOUT);

  it("renews a subscription on its own clock, as an off-session Subscription charge", async () => {
    const { customer, method } = await savedCard();
    const { CreateSubscription, GetSubscription } = Subscriptions();
    const subscription = await CreateSubscription(
      {
        reference: reference(),
        customer,
        paymentMethod: method,
        amount: PERIOD,
        interval: "month",
        billingAnchor: wholeSecondsFromNow(ANCHOR_DELAY_MS),
      },
      key(),
    );
    assert.equal(subscription.latestPayment, undefined);

    const renewed = await WaitFor(
      () => GetSubscription(subscription.id),
      (current) => current.latestPayment !== undefined,
      "the renewal clock charges at the anchor with nobody calling",
    );
    const charge = await Settled(renewed.latestPayment ?? "", "succeeded");
    assert.equal(charge.paymentMethod, method);
    assert.equal(charge.customer, customer);
    assert.equal(charge.metadata?.[SUBSCRIPTION_METADATA_KEY], subscription.id);
    assert.deepEqual((await GetPayment(charge.id)).amountCaptured, PERIOD);

    const standIn = CurrentStandIn();
    if (!standIn) return;
    const [{ body }] = CallsAbout(standIn, "/payments", charge.id);
    assert.equal(body.shopperInteraction, "ContAuth");
    assert.equal(body.recurringProcessingModel, "Subscription");
    assert.equal(body.shopperReference, customer);
  });
});
