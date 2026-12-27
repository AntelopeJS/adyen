import { randomBytes } from "node:crypto";

import answers from "./fixtures/answers.json";
import requests from "./fixtures/requests.json";
import type { Call, Reply } from "./server";
import { IsText } from "../../implementations/payment/guards";
import {
  IsJsonObject,
  type JsonObject,
  type JsonValue,
} from "../../implementations/payment/json";
import type { EventCode, NotificationFacts, WebhookQueue } from "./webhooks";

interface Money {
  value: number;
  currency: string;
}

export interface SimPayment {
  pspReference: string;
  merchantAccount: string;
  reference: string;
  amount: Money;
  holderName: string;
  capturable: number;
  captured: number;
  refunded: number;
  /** The payments of the paid order this one belongs to. */
  order: SimPayment[];
}

interface SimSession {
  request: JsonObject;
  remaining: number;
  parts: SimPayment[];
  order?: Pick<
    SimPayment,
    "amount" | "merchantAccount" | "pspReference" | "reference"
  >;
}

interface SimRedirect {
  request: JsonObject;
}

type StoredMethod =
  (typeof answers.storedPaymentMethods.storedPaymentMethods)[number] & {
    createdAt: string;
  };

type Operation = "capture" | "cancel" | "refund" | "reversal";

interface Verdict {
  eventCode: EventCode;
  reason: string;
}

export type CaptureSetting = "immediate" | "manual";

const PSP_REFERENCE_BYTES = 8;
const SESSION_LIFETIME_MS = 60 * 60 * 1000;
const CREATED = 201;
const FORBIDDEN = 403;
const UNPROCESSABLE = 422;
const ENROLLED_CARD = "4917610000000000";
const TEST_PREFIX = "test_";
const CAPTURE_FAILS = "capture failed";

const REFUSALS = new Map([
  ["CARD_EXPIRED", { refusalReason: "Expired Card", refusalReasonCode: "6" }],
  ["DECLINED", { refusalReason: "Refused", refusalReasonCode: "2" }],
  [
    "NOT_ENOUGH_BALANCE",
    { refusalReason: "Not enough balance", refusalReasonCode: "12" },
  ],
]);

const OPERATION_BY_PATH = new Map<string, Operation>([
  ["captures", "capture"],
  ["cancels", "cancel"],
  ["refunds", "refund"],
  ["reversals", "reversal"],
]);

function newReference(): string {
  return randomBytes(PSP_REFERENCE_BYTES).toString("hex").toUpperCase();
}

function objectOf(value: JsonValue | undefined): JsonObject {
  return IsJsonObject(value) ? value : {};
}

function textOf(value: JsonValue | undefined): string {
  return IsText(value) ? value : "";
}

function moneyOf(value: JsonValue | undefined): Money {
  const { value: units, currency } = objectOf(value);
  return { value: Number(units ?? 0), currency: textOf(currency) };
}

function sessionId(url: string): string {
  return new URL(url).pathname.split("/").pop() ?? "";
}

function refusal(errorCode: string, message: string): Reply {
  const body = { ...answers.unprocessable, errorCode, message };
  return { status: UNPROCESSABLE, body };
}

function refuseMalformed(
  kind: keyof typeof requests,
  body: JsonObject,
): Reply | undefined {
  const { known, required } = requests[kind];
  const missing = required.find((field) => body[field] === undefined);
  if (missing === "returnUrl") {
    return { status: UNPROCESSABLE, body: answers.unprocessable };
  }
  if (missing)
    return refusal("158", `Required field '${missing}' not provided`);
  const unknown = Object.keys(body).find((field) => !known.includes(field));
  if (!unknown) return undefined;
  const message = `Structure of the request contains the unknown field: ${unknown}`;
  return { status: 400, body: { ...answers.badRequest, message } };
}

export class Platform {
  readonly payments = new Map<string, SimPayment>();
  isModificationReferenceEchoed = false;
  private readonly sessions = new Map<string, SimSession>();
  private readonly redirects = new Map<string, SimRedirect>();
  private readonly stored = new Map<string, StoredMethod[]>();

  constructor(
    private readonly merchants: Map<string, CaptureSetting>,
    private readonly webhooks: WebhookQueue,
    private readonly origin: () => string,
  ) {}

  handle(call: Call): Reply | undefined {
    const [, , resource, id, action] = call.path.split("/");
    const merchant =
      call.body.merchantAccount ?? call.query.get("merchantAccount");
    if (!this.merchants.has(textOf(merchant ?? undefined))) {
      return { status: FORBIDDEN, body: answers.forbidden };
    }
    if (resource === "storedPaymentMethods") return this.tokens(call, id);
    if (call.method !== "POST") return undefined;
    if (resource === "sessions" && !id) return this.openSession(call.body);
    if (resource !== "payments") return undefined;
    if (!id) return this.pay(call.body);
    const operation = OPERATION_BY_PATH.get(action ?? "");
    return operation && this.modify(id, operation, call.body);
  }

  visitRedirect(id: string, isAuthenticated: boolean): boolean {
    const redirect = this.redirects.get(id);
    if (!redirect) return false;
    this.redirects.delete(id);
    this.decide(redirect.request, isAuthenticated ? undefined : "11");
    return true;
  }

  /** A `value` below what remains to pay makes the page open an order. */
  payHostedPage(url: string, paymentMethod: JsonObject, value?: number): void {
    const session = this.sessionAt(url);
    const { storePaymentMethodMode, ...request } = session.request;
    const { currency } = moneyOf(request.amount);
    const paid = value ?? session.remaining;
    if (paid < session.remaining && !session.order) {
      session.order = {
        amount: moneyOf(request.amount),
        merchantAccount: textOf(request.merchantAccount),
        pspReference: newReference(),
        reference: textOf(request.reference),
      };
      this.notify("ORDER_OPENED", session.order);
    }
    const answer = this.decide({
      ...request,
      amount: { value: paid, currency },
      paymentMethod,
      storePaymentMethod: storePaymentMethodMode === "enabled",
    });
    const payment = this.payments.get(textOf(answer.pspReference));
    if (!payment || answer.resultCode !== "Authorised") return;
    session.parts.push(payment);
    session.remaining -= paid;
    if (session.remaining > 0) return;
    this.sessions.delete(sessionId(url));
    if (!session.order) return;
    for (const part of session.parts) part.order = session.parts;
    this.notify("ORDER_CLOSED", session.order);
  }

  cancelOrder(url: string): void {
    const session = this.sessionAt(url);
    if (!session.order) throw new Error("The hosted page has no order");
    this.notify("ORDER_CLOSED", session.order, undefined, "Order canceled");
    session.order = undefined;
    session.parts = [];
    session.remaining = moneyOf(session.request.amount).value;
  }

  closeOffer(merchantAccount: string, merchantReference: string): void {
    this.notify("OFFER_CLOSED", {
      merchantAccount,
      reference: merchantReference,
      pspReference: newReference(),
      amount: { value: 0, currency: "EUR" },
    });
  }

  report(
    eventCode: EventCode,
    pspReference: string,
    value?: number,
    ownReference = newReference(),
  ): void {
    const payment = this.payments.get(pspReference);
    if (!payment) throw new Error(`No payment ${pspReference}`);
    const amount = { ...payment.amount, value: value ?? payment.amount.value };
    const isOwn = eventCode === "EXPIRE" || eventCode === "PENDING";
    this.notify(
      eventCode,
      { ...payment, amount, pspReference: isOwn ? pspReference : ownReference },
      isOwn ? undefined : pspReference,
    );
  }

  private sessionAt(url: string): SimSession {
    const session = this.sessions.get(sessionId(url));
    if (!session) throw new Error("The hosted page takes no payment");
    return session;
  }

  private notify(
    eventCode: EventCode,
    about: Pick<
      SimPayment,
      "amount" | "merchantAccount" | "pspReference" | "reference"
    >,
    originalReference?: string,
    reason = "",
  ): void {
    const isRejection = eventCode.endsWith("_FAILED");
    const facts: NotificationFacts = {
      eventCode,
      merchantAccountCode: about.merchantAccount,
      merchantReference: about.reference,
      pspReference: about.pspReference,
      amount: about.amount,
      isSuccess: isRejection || !reason,
      reason,
    };
    if (originalReference) facts.originalReference = originalReference;
    this.webhooks.send(facts);
  }

  private openSession(request: JsonObject): Reply {
    const malformed = refuseMalformed("session", request);
    if (malformed) return malformed;
    const id = `CS${newReference()}`;
    const { value } = moneyOf(request.amount);
    this.sessions.set(id, { request, remaining: value, parts: [] });
    return {
      status: CREATED,
      body: {
        ...answers.session,
        ...request,
        id,
        url: `${this.origin()}/hosted/${id}`,
        expiresAt: new Date(Date.now() + SESSION_LIFETIME_MS).toISOString(),
      },
    };
  }

  private pay(request: JsonObject): Reply {
    const malformed = refuseMalformed("payment", request);
    if (malformed) return malformed;
    const method = objectOf(request.paymentMethod);
    if (method.storedPaymentMethodId && !this.findToken(request)) {
      return refusal("803", "PaymentDetail not found");
    }
    if (this.mustAuthenticate(request)) return this.redirect(request);
    return { status: 200, body: this.decide(request) };
  }

  private mustAuthenticate(request: JsonObject): boolean {
    const { encryptedCardNumber } = objectOf(request.paymentMethod);
    const isEnrolled = textOf(encryptedCardNumber).endsWith(ENROLLED_CARD);
    const isPresent = request.shopperInteraction === "Ecommerce";
    return Boolean(
      isPresent && isEnrolled && request.browserInfo && request.origin,
    );
  }

  private redirect(request: JsonObject): Reply {
    const id = newReference();
    this.redirects.set(id, { request });
    const url = `${this.origin()}/redirect/${id}`;
    const action = { ...answers.redirect.action, method: "GET", url };
    return { status: 200, body: { resultCode: "RedirectShopper", action } };
  }

  private decide(
    request: JsonObject,
    authenticationFailure?: string,
  ): JsonObject {
    const holderName = textOf(objectOf(request.paymentMethod).holderName);
    const refused = authenticationFailure
      ? {
          refusalReason: "3D Not Authenticated",
          refusalReasonCode: authenticationFailure,
        }
      : REFUSALS.get(holderName);
    const payment: SimPayment = {
      pspReference: newReference(),
      merchantAccount: textOf(request.merchantAccount),
      reference: textOf(request.reference),
      amount: moneyOf(request.amount),
      holderName,
      capturable: 0,
      captured: 0,
      refunded: 0,
      order: [],
    };
    const { pspReference } = payment;
    this.payments.set(pspReference, payment);
    this.notify(
      "AUTHORISATION",
      payment,
      undefined,
      refused && refused.refusalReason,
    );
    if (refused) return { ...refused, pspReference, resultCode: "Refused" };
    payment.capturable = payment.amount.value;
    if (this.isCapturedAtOnce(request)) {
      this.capture(payment, payment.amount.value);
      if (holderName === CAPTURE_FAILS) {
        this.report("CAPTURE_FAILED", pspReference);
      }
    }
    return {
      ...answers.payment,
      pspReference,
      merchantReference: payment.reference,
      additionalData: {
        ...answers.payment.additionalData,
        ...this.store(request),
      },
    };
  }

  private isCapturedAtOnce(request: JsonObject): boolean {
    if (objectOf(request.additionalData).manualCapture === "true") return false;
    if (request.captureDelayHours !== undefined) {
      return request.captureDelayHours === 0;
    }
    const merchant = textOf(request.merchantAccount);
    return this.merchants.get(merchant) === "immediate";
  }

  /** One partial capture releases the rest of the authorisation. */
  private capture(payment: SimPayment, value: number): void {
    payment.captured = value;
    payment.capturable = 0;
  }

  private store(request: JsonObject): JsonObject {
    const shopper = textOf(request.shopperReference);
    if (!request.storePaymentMethod || !shopper) return {};
    const { encryptedCardNumber, encryptedExpiryMonth, encryptedExpiryYear } =
      objectOf(request.paymentMethod);
    const plain = (field: JsonValue | undefined) =>
      textOf(field).replace(TEST_PREFIX, "");
    const [example] = answers.storedPaymentMethods.storedPaymentMethods;
    const token: StoredMethod = {
      ...example,
      id: newReference(),
      expiryMonth: plain(encryptedExpiryMonth),
      expiryYear: plain(encryptedExpiryYear).slice(-2),
      lastFour: plain(encryptedCardNumber).slice(-4),
      shopperReference: shopper,
      createdAt: new Date().toISOString(),
    };
    this.stored.set(shopper, [...(this.stored.get(shopper) ?? []), token]);
    return {
      "tokenization.shopperReference": shopper,
      "tokenization.storedPaymentMethodId": token.id,
    };
  }

  private findToken(request: JsonObject): StoredMethod | undefined {
    const { storedPaymentMethodId } = objectOf(request.paymentMethod);
    const tokens = this.stored.get(textOf(request.shopperReference)) ?? [];
    return tokens.find(({ id }) => id === storedPaymentMethodId);
  }

  private tokens(call: Call, id: string | undefined): Reply | undefined {
    const shopper = call.query.get("shopperReference") ?? "";
    const tokens = this.stored.get(shopper) ?? [];
    if (call.method === "GET" && !id) {
      const body = {
        merchantAccount: call.query.get("merchantAccount"),
        shopperReference: shopper,
        storedPaymentMethods: tokens,
      };
      return { status: 200, body };
    }
    if (call.method !== "DELETE") return undefined;
    if (!tokens.some((token) => token.id === id)) {
      return refusal("803", "PaymentDetail not found");
    }
    this.stored.set(
      shopper,
      tokens.filter((token) => token.id !== id),
    );
    return { status: 204 };
  }

  private modify(id: string, operation: Operation, body: JsonObject): Reply {
    const malformed = refuseMalformed(operation, body);
    if (malformed) return malformed;
    const payment = this.payments.get(id);
    if (!payment) {
      return refusal(
        "167",
        "Original pspReference required for this operation",
      );
    }
    const pspReference = newReference();
    const amount = body.amount ? moneyOf(body.amount) : payment.amount;
    const { eventCode, reason } = this.verdict(
      payment,
      operation,
      amount.value,
    );
    const reference = this.isModificationReferenceEchoed
      ? textOf(body.reference)
      : payment.reference;
    const about = { ...payment, amount, pspReference, reference };
    this.notify(eventCode, about, id, reason);
    if (operation === "capture" && payment.holderName === CAPTURE_FAILS) {
      this.report("CAPTURE_FAILED", id, amount.value, pspReference);
    }
    if (operation === "refund" && payment.holderName === "refund failed") {
      this.report("REFUND_FAILED", id, amount.value, pspReference);
    }
    return {
      status: CREATED,
      body: {
        ...answers[operation],
        ...body,
        paymentPspReference: id,
        pspReference,
      },
    };
  }

  private verdict(
    payment: SimPayment,
    operation: Operation,
    value: number,
  ): Verdict {
    switch (operation) {
      case "capture":
        return {
          eventCode: "CAPTURE",
          reason: this.tryCapture(payment, value),
        };
      case "refund":
        return { eventCode: "REFUND", reason: this.tryRefund(payment, value) };
      case "cancel":
        return { eventCode: "CANCELLATION", reason: this.tryCancel(payment) };
      case "reversal":
        for (const part of payment.order) {
          if (part !== payment) this.tryReversal(part);
        }
        return {
          eventCode: "CANCEL_OR_REFUND",
          reason: this.tryReversal(payment),
        };
    }
  }

  private tryReversal(payment: SimPayment): string {
    return payment.captured > 0
      ? this.tryRefund(payment, payment.captured)
      : this.tryCancel(payment);
  }

  private tryCapture(payment: SimPayment, value: number): string {
    if (value > payment.capturable) return "Insufficient balance on payment";
    this.capture(payment, value);
    return "";
  }

  private tryCancel(payment: SimPayment): string {
    if (payment.capturable === 0) return "Insufficient balance on payment";
    payment.capturable = 0;
    return "";
  }

  private tryRefund(payment: SimPayment, value: number): string {
    if (payment.captured === 0) {
      return "Transaction hasn't been captured, refund not possible";
    }
    if (payment.refunded + value > payment.captured) {
      return "Requested refund amount too high";
    }
    payment.refunded += value;
    return "";
  }
}
