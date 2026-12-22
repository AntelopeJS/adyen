import assert from "node:assert/strict";
import {
  CreateCustomer,
  GetCustomer,
  GetPayment,
} from "@antelopejs/interface-payment";

import { BaseUrl } from "../config";
import { SECONDARY } from "./constants";
import { ResolveEnvironment } from "./environment";
import { Charge, SUITE_TIMEOUT, RequireStandIn, key } from "./support";

const ACCOUNT = { apiKey: "key", merchantAccount: "Merchant" };
const LIVE_RUN = {
  ADYEN_API_KEY: "key",
  ADYEN_MERCHANT_ACCOUNT: "Merchant",
  ADYEN_HMAC_KEY: "aa",
  ADYEN_WEBHOOK_PORT: "8080",
};

describe("[adyen] environments", () => {
  it("calls the merchant's own host once a live URL prefix is set, and the test host until then", () => {
    assert.equal(BaseUrl(ACCOUNT), "https://checkout-test.adyen.com/v72");
    assert.equal(
      BaseUrl({ ...ACCOUNT, liveUrlPrefix: "1797a841fbb37ca7-AdyenDemo" }),
      "https://1797a841fbb37ca7-AdyenDemo-checkout-live.adyenpayments.com/checkout/v72",
    );
  });

  it("refuses a live URL prefix that would send the API key to another host", () => {
    for (const liveUrlPrefix of ["evil.example/", "https://x", "a.b", "a@b"]) {
      assert.throws(() => BaseUrl({ ...ACCOUNT, liveUrlPrefix }));
    }
  });

  it("runs on a real account only with everything it needs", () => {
    assert.equal(ResolveEnvironment({}).mode, "stand-in");
    assert.equal(ResolveEnvironment(LIVE_RUN).mode, "live");
    assert.throws(
      () => ResolveEnvironment({ ...LIVE_RUN, ADYEN_HMAC_KEY: undefined }),
      /ADYEN_HMAC_KEY/,
    );
  });
});

describe("[adyen] accounts", function () {
  this.timeout(SUITE_TIMEOUT);

  it("keeps the payments and customers of one account from another", async function () {
    RequireStandIn(this);
    const payment = await Charge({}, SECONDARY);
    assert.equal((await GetPayment(payment.id, SECONDARY)).id, payment.id);
    await assert.rejects(() => GetPayment(payment.id), {
      name: "PaymentNotFoundError",
    });
    const customer = await CreateCustomer({}, key(), SECONDARY);
    await assert.rejects(() => GetCustomer(customer.id), {
      name: "CustomerNotFoundError",
    });
  });

  it("captures at once on an account set to manual capture, unless asked only to authorize", async function () {
    RequireStandIn(this);
    const charged = await Charge({}, SECONDARY);
    assert.equal(charged.status, "succeeded");
    const held = await Charge({ authorizeOnly: true }, SECONDARY);
    assert.equal(held.status, "authorized");
  });

  it("refuses an account it was not configured with", async () => {
    await assert.rejects(() => GetPayment("any", "nowhere"), /"nowhere"/);
  });
});
