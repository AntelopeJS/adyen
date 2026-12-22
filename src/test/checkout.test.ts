import assert from "node:assert/strict";
import {
  CapturePayment,
  type CheckoutSession,
  CreateCheckoutSession,
  CreateCustomer,
  GetCheckoutSession,
  GetPayment,
  ListPaymentMethods,
} from "@antelopejs/interface-payment";

import { CARDS, SECONDARY } from "./constants";
import {
  CallsAbout,
  EventFor,
  Events,
  RETURN_URL,
  RequireStandIn,
  SUITE_TIMEOUT,
  WaitFor,
  key,
  reference,
} from "./support";

type SessionRequest = Parameters<typeof CreateCheckoutSession>[0];

function openSession(
  overrides: Partial<SessionRequest> = {},
  provider?: string,
): Promise<CheckoutSession> {
  return CreateCheckoutSession(
    {
      amount: { value: 2500, currency: "EUR" },
      reference: reference(),
      successUrl: RETURN_URL,
      cancelUrl: `${RETURN_URL}/cancel`,
      ...overrides,
    },
    key(),
    provider,
  );
}

function sessionReaches(id: string, status: CheckoutSession["status"]) {
  return WaitFor(
    () => GetCheckoutSession(id),
    (session) => session.status === status,
    `session ${id} reaches ${status}`,
  );
}

describe("[adyen] hosted checkout", function () {
  this.timeout(SUITE_TIMEOUT);

  it("ties the payment made on the page to its session", async function () {
    const standIn = RequireStandIn(this);
    const session = await openSession({ metadata: { order: "7" } });
    assert.equal(session.status, "requires_action");
    assert.equal(session.payment, undefined);

    standIn.platform.payHostedPage(session.redirectUrl, CARDS.approved);
    const paid = await sessionReaches(session.id, "succeeded");
    const payment = await GetPayment(paid.payment ?? "");
    assert.equal(payment.amountCaptured.value, 2500);
    assert.deepEqual(payment.metadata, { order: "7" });
  });

  it("stays open after a refused attempt, because the payer can try again on the page", async function () {
    const standIn = RequireStandIn(this);
    const { id, redirectUrl } = await openSession();
    standIn.platform.payHostedPage(redirectUrl, CARDS.declined);
    await standIn.webhooks.idle();
    assert.equal((await GetCheckoutSession(id)).status, "requires_action");
    assert.ok(!Events.some((event) => event.payment?.id === id));

    standIn.platform.payHostedPage(redirectUrl, CARDS.approved);
    await sessionReaches(id, "succeeded");
  });

  it("holds the funds of an authorize-only session until they are captured", async function () {
    const standIn = RequireStandIn(this);
    const { id, redirectUrl } = await openSession({ authorizeOnly: true });
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved);
    await EventFor("payment.authorized", id);
    const captured = await CapturePayment(id, key());
    assert.equal(captured.amountCaptured.value, 2500);
  });

  it("saves the card a payer uses on the page", async function () {
    const standIn = RequireStandIn(this);
    const customer = await CreateCustomer({}, key());
    const { id, redirectUrl } = await openSession({
      customer: customer.id,
      savePaymentMethod: true,
    });
    standIn.platform.payHostedPage(redirectUrl, CARDS.approved);
    await sessionReaches(id, "succeeded");
    assert.equal((await ListPaymentMethods(customer.id)).length, 1);
  });

  it("sends the page's country, theme and language", async function () {
    const standIn = RequireStandIn(this);
    const { id } = await openSession({ locale: "fr" }, SECONDARY);
    const [{ body }] = CallsAbout(standIn, "/sessions", id);
    assert.equal(body.mode, "hosted");
    assert.equal(body.countryCode, "NL");
    assert.equal(body.themeId, "suite-theme");
    assert.equal(body.shopperLocale, "fr-FR");
  });

  const LOCALES = [
    { locale: "en-GB", sent: "en-GB" },
    { locale: "da", sent: "da-DK" },
    { locale: "es-419", sent: "es-MX" },
    { locale: "nb", sent: "no-NO" },
    { locale: "pt", sent: "pt-PT" },
    { locale: "zh-TW", sent: "zh-TW" },
    { locale: "fil", sent: undefined },
    { locale: "auto", sent: undefined },
  ] as const;

  for (const { locale, sent } of LOCALES) {
    it(`sends ${sent ?? "no language"} for ${locale}`, async function () {
      const standIn = RequireStandIn(this);
      const { id } = await openSession({ locale });
      const [{ body }] = CallsAbout(standIn, "/sessions", id);
      assert.equal(body.shopperLocale, sent);
    });
  }
});
