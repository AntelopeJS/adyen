import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AsyncResource } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { type IncomingMessage, type Server, createServer } from "node:http";
import {
  type CheckoutSession,
  CreateCheckoutSession,
  CreateCustomer,
  CreatePayment,
  GetCheckoutSession,
  GetPayment,
  ListPaymentMethods,
  type Payment,
  type PaymentEvent,
  type PaymentMethod,
  type PaymentStatus,
  VerifyWebhook,
} from "@antelopejs/interface-payment";

import { ResolveEnvironment } from "./environment";
import { CurrentStandIn, type StandIn } from "./standin";
import { IsAddress } from "./standin/server";
import type { SimPayment } from "./standin/platform";
import { IsText } from "../implementations/payment/guards";
import {
  CARDS,
  ComponentState,
  HMAC_KEY,
  MERCHANT_ACCOUNT,
  SECONDARY,
  SECONDARY_HMAC_KEY,
  SECONDARY_MERCHANT_ACCOUNT,
} from "./constants";

export const SUITE_TIMEOUT = 60_000;
export const RETURN_URL = "https://merchant.invalid/return";
const WAIT_TIMEOUT = 20_000;
const WAIT_INTERVAL = 20;

export function key(): string {
  return `adyen-suite-${randomUUID()}`;
}

export function reference(): string {
  return `suite-${randomUUID()}`;
}

export function RequireStandIn(context: Mocha.Context): StandIn {
  const standIn = CurrentStandIn();
  if (!standIn) context.skip();
  return standIn;
}

export async function WaitFor<T>(
  read: () => Promise<T> | T,
  isDone: (value: T) => boolean,
  label: string,
): Promise<T> {
  const deadline = Date.now() + WAIT_TIMEOUT;
  let value = await read();
  while (!isDone(value) && Date.now() < deadline) {
    await delay(WAIT_INTERVAL);
    value = await read();
  }
  assert.ok(isDone(value), `${label}: last seen ${JSON.stringify(value)}`);
  return value;
}

export function Settled(
  id: string,
  status: PaymentStatus,
  provider?: string,
): Promise<Payment> {
  return WaitFor(
    () => GetPayment(id, provider),
    (payment) => payment.status === status,
    `payment ${id} reaches ${status}`,
  );
}

export async function SaveCard(
  provider?: string,
): Promise<{ customer: string; method: PaymentMethod }> {
  const customer = await CreateCustomer({}, key(), provider);
  const saving = await Charge(
    {
      customer: customer.id,
      savePaymentMethod: true,
      offSession: false,
      returnUrl: RETURN_URL,
    },
    provider,
  );
  await Settled(saving.id, "succeeded", provider);
  const [method] = await WaitFor(
    () => ListPaymentMethods(customer.id, provider),
    (methods) => methods.length > 0,
    `customer ${customer.id} has a saved card`,
  );
  return { customer: customer.id, method };
}

type PaymentRequest = Parameters<typeof CreatePayment>[0];

export function Charge(
  overrides: Partial<PaymentRequest> = {},
  provider?: string,
): Promise<Payment> {
  return CreatePayment(
    {
      amount: { value: 2500, currency: "EUR" },
      reference: reference(),
      paymentMethod: ComponentState(CARDS.approved),
      offSession: true,
      ...overrides,
    },
    key(),
    provider,
  );
}

type SessionRequest = Parameters<typeof CreateCheckoutSession>[0];

export function OpenSession(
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

export function SessionReaches(id: string, status: CheckoutSession["status"]) {
  return WaitFor(
    () => GetCheckoutSession(id),
    (session) => session.status === status,
    `session ${id} reaches ${status}`,
  );
}

export function CallsAbout(standIn: StandIn, path: string, record: string) {
  return standIn.server.calls.filter(({ path: called, body }) => {
    const { reference: sent } = body;
    return called.endsWith(path) && IsText(sent) && sent.endsWith(record);
  });
}

export function PartsOf(standIn: StandIn, record: string): SimPayment[] {
  return [...standIn.platform.payments.values()].filter((payment) =>
    payment.reference.endsWith(record),
  );
}

export const Events: PaymentEvent[] = [];

export function EventFor(
  type: PaymentEvent["type"],
  payment: string,
): Promise<PaymentEvent> {
  const find = () =>
    Events.find(
      (event) =>
        event.type === type &&
        [event.payment?.id, event.refund?.payment, event.dispute?.payment]
          .filter(Boolean)
          .includes(payment),
    );
  return WaitFor(find, Boolean, `${type} for ${payment}`).then((event) => {
    assert.ok(event);
    return event;
  });
}

async function verify(request: IncomingMessage): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk);
  }
  const provider = request.url === `/${SECONDARY}` ? SECONDARY : undefined;
  try {
    const event = await VerifyWebhook(
      { body: Buffer.concat(chunks), headers: request.headers },
      provider,
    );
    if (event) Events.push(event);
    return 200;
  } catch (error) {
    return error instanceof Error && error.name === "WebhookVerificationError"
      ? 403
      : 500;
  }
}

let endpoint: Server | undefined;

function connectStandIn(origin: string): void {
  const standIn = CurrentStandIn();
  standIn?.webhooks.register(MERCHANT_ACCOUNT, {
    url: `${origin}/`,
    hmacKey: HMAC_KEY,
  });
  standIn?.webhooks.register(SECONDARY_MERCHANT_ACCOUNT, {
    url: `${origin}/${SECONDARY}`,
    hmacKey: SECONDARY_HMAC_KEY,
  });
}

async function openEndpoint(): Promise<void> {
  const environment = ResolveEnvironment(process.env);
  const answer = AsyncResource.bind(verify);
  const server = createServer((request, response) => {
    void answer(request).then((status) => {
      response.statusCode = status;
      response.end();
    });
  });
  endpoint = server;
  const port = environment.mode === "live" ? environment.webhookPort : 0;
  await new Promise<void>((resolve) => {
    server.listen(port, resolve);
  });
  const address = server.address();
  assert.ok(IsAddress(address));
  connectStandIn(`http://127.0.0.1:${address.port}`);
}

before(openEndpoint);

after(async () => {
  await CurrentStandIn()?.webhooks.idle();
  endpoint?.closeAllConnections();
  endpoint?.close();
});
