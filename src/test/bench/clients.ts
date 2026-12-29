import { CheckoutAPI, Client, Types } from "@adyen/api-library";
import { EnvironmentEnum } from "@adyen/api-library/lib/src/config";
import HttpURLConnectionClient from "@adyen/api-library/lib/src/httpClient/httpURLConnectionClient";

import { STAND_IN_API_KEY } from "../standin";
import { CARDS, MERCHANT_ACCOUNT } from "../constants";
import { AdyenClient } from "../../implementations/payment/http";
import { IsJsonObject, ParseJson } from "../../implementations/payment/json";
import { IsText } from "../../implementations/payment/guards";
import { IsAdyenPayment } from "../../implementations/payment/adyen-types";

export type Pay = (idempotencyKey: string) => Promise<string>;

type Connect = (baseUrl: string, timeoutMs: number) => Pay;

const { RecurringProcessingModelEnum, ShopperInteractionEnum } =
  Types.checkout.PaymentRequest;

function paymentBody(key: string) {
  return {
    merchantAccount: MERCHANT_ACCOUNT,
    amount: { value: 2500, currency: "EUR" },
    reference: `bench-${key}`,
    captureDelayHours: 0,
    paymentMethod: CARDS.approved,
    shopperInteraction: "ContAuth",
    recurringProcessingModel: "Subscription",
    returnUrl: "https://off-session.invalid/",
  };
}

const payWithModule: Connect = (baseUrl, timeoutMs) => {
  const apiKey = STAND_IN_API_KEY;
  const client = new AdyenClient({ baseUrl, apiKey, timeoutMs });
  return async (idempotencyKey) => {
    const body = paymentBody(idempotencyKey);
    const answer = await client.send(
      { method: "POST", path: "/payments", body, idempotencyKey },
      IsAdyenPayment,
    );
    return answer.resultCode;
  };
};

const payWithFetch: Connect = (baseUrl, timeoutMs) => async (key) => {
  const response = await fetch(`${baseUrl}/payments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": key,
      "x-api-key": STAND_IN_API_KEY,
    },
    body: JSON.stringify(paymentBody(key)),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const answer = ParseJson(await response.text());
  return IsJsonObject(answer) && IsText(answer.resultCode)
    ? answer.resultCode
    : `HTTP ${response.status}`;
};

function payWithLibrary(agentOptions: { keepAlive?: boolean }): Connect {
  return (baseUrl, timeoutMs) => {
    const config = {
      apiKey: STAND_IN_API_KEY,
      connectionTimeoutMillis: timeoutMs,
      environment: EnvironmentEnum.TEST,
    };
    const http = new HttpURLConnectionClient(agentOptions);
    const { PaymentsApi } = new CheckoutAPI(new Client(config, http));
    Object.assign(PaymentsApi, { baseUrl });
    return async (idempotencyKey) => {
      const request: Types.checkout.PaymentRequest = {
        ...paymentBody(idempotencyKey),
        paymentMethod: {
          ...CARDS.approved,
          type: Types.checkout.CardDetails.TypeEnum.Scheme,
        },
        recurringProcessingModel: RecurringProcessingModelEnum.Subscription,
        shopperInteraction: ShopperInteractionEnum.ContAuth,
      };
      const answer = await PaymentsApi.payments(request, { idempotencyKey });
      return answer.resultCode ?? "no result";
    };
  };
}

export const CLIENTS = new Map<string, Connect>([
  ["module", payWithModule],
  ["fetch", payWithFetch],
  ["Adyen's library", payWithLibrary({})],
  ["Adyen's library, keepalive on", payWithLibrary({ keepAlive: true })],
]);
