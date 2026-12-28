import {
  type Amount,
  CustomerNotFoundError,
  InvalidPaymentStateError,
  type Payment,
  PaymentError,
  type PaymentFailure,
  type PaymentFailureCode,
  type PaymentRequest,
  isTerminalPaymentStatus,
} from "@antelopejs/interface-payment";

import { IsText } from "./guards";
import { IsJsonObject, ParseJson } from "./json";
import { ToAdyenAmount } from "./currency";
import { TranslatingMethod } from "./errors";
import { type Account, GetAccount } from "./accounts";
import {
  type AdyenInteraction,
  type AdyenPayerInput,
  type AdyenPayment,
  type AdyenPaymentRequest,
  IsAdyenPayment,
} from "./adyen-types";
import { Authorisation, StatusOf, ToPayment } from "./ledger";
import { HashId, MethodId, ParseMethodId, type SavedMethod } from "./ids";
import {
  CommonFields,
  CreateOnce,
  DraftOf,
  FindAnswered,
  RequireCustomer,
} from "./creation";
import { AwaitSettlement, Modify, RequirePayment } from "./modifications";
import type {
  AuthorisationState,
  PaymentChange,
  PaymentRecord,
} from "./records";

const CARD = "scheme";
const REDIRECT = "redirect";

/**
 * What an error calls a method that has no identifier. The text of
 * `paymentMethod` may be the payer's `state.data`, which must not reach a log.
 */
const UNNAMED_METHOD = "the paymentMethod of this request";

/**
 * Adyen's schema requires a `returnUrl` on every payment, and an off-session
 * charge has none to give: nobody is there to be redirected.
 */
const UNVISITED_RETURN_URL = "https://off-session.invalid/";

/** https://docs.adyen.com/online-payments/build-your-integration/payment-result-codes. */
const STATE_BY_RESULT = new Map<string, AuthorisationState>([
  ["Authorised", "authorised"],
  ["Cancelled", "canceled"],
  ["Error", "refused"],
  ["Refused", "refused"],
]);

/** https://docs.adyen.com/development-resources/refusal-reasons. */
const FAILURE_BY_REFUSAL = new Map<string, PaymentFailureCode>([
  ["4", "processing_error"],
  ["6", "expired_card"],
  ["8", "incorrect_details"],
  ["9", "processing_error"],
  ["11", "authentication_failed"],
  ["12", "insufficient_funds"],
  ["16", "canceled_by_payer"],
  ["17", "incorrect_details"],
  ["21", "processing_error"],
  ["24", "incorrect_details"],
  ["32", "incorrect_details"],
  ["38", "authentication_failed"],
  ["39", "authentication_failed"],
  ["40", "processing_error"],
  ["42", "authentication_failed"],
]);

const NEEDS_PAYER = new Set([
  "ChallengeShopper",
  "IdentifyShopper",
  "PresentToShopper",
  "RedirectShopper",
]);

interface Source {
  input: AdyenPayerInput;
  type: string;
  saved?: SavedMethod;
}

function parseComponentState(state: string): AdyenPayerInput {
  const parsed = ParseJson(state);
  if (!IsJsonObject(parsed) || !IsJsonObject(parsed.paymentMethod)) {
    throw new PaymentError(
      "paymentMethod is not the JSON of Drop-in's or a Component's state.data",
      "invalid_payment_method",
    );
  }
  const { paymentMethod, billingAddress, browserInfo, origin, riskData } =
    parsed;
  return { paymentMethod, billingAddress, browserInfo, origin, riskData };
}

function fromComponent(state: string, customer: string | undefined): Source {
  const input = parseComponentState(state);
  const { type, storedPaymentMethodId: stored } = input.paymentMethod;
  const source: Source = { input, type: IsText(type) ? type : CARD };
  if (IsText(stored) && customer) {
    source.saved = { customer, type: source.type, stored };
  }
  return source;
}

function sourceOf(request: PaymentRequest): Source {
  const method = request.paymentMethod;
  if (!method) {
    throw new PaymentError(
      "Adyen needs a paymentMethod: a saved method, or the JSON of Drop-in's or a Component's state.data",
      "payment_method_required",
    );
  }
  if (method.startsWith("{")) return fromComponent(method, request.customer);
  const saved = ParseMethodId(method);
  const isOwn = !request.customer || request.customer === saved?.customer;
  if (!saved || !isOwn) {
    throw new CustomerNotFoundError(
      saved ? method : UNNAMED_METHOD,
      "payment method",
    );
  }
  return {
    input: {
      paymentMethod: { type: saved.type, storedPaymentMethodId: saved.stored },
    },
    type: saved.type,
    saved,
  };
}

function assertConsistent(request: PaymentRequest): void {
  if (request.savePaymentMethod && request.offSession) {
    throw new PaymentError(
      "savePaymentMethod cannot be combined with offSession: a mandate can only be taken from a payer who is present",
    );
  }
  if (request.savePaymentMethod && !request.customer) {
    throw new PaymentError("savePaymentMethod requires a customer");
  }
  if (!request.offSession && !request.returnUrl) {
    throw new PaymentError(
      "A payment needs a returnUrl unless it is off-session: any payment may turn out to need authentication",
    );
  }
}

function interaction(
  account: Account,
  request: PaymentRequest,
  source: Source,
): AdyenInteraction {
  if (request.offSession) {
    return {
      shopperInteraction: "ContAuth",
      recurringProcessingModel: account.recurringProcessingModel,
    };
  }
  const authentication = {
    threeDSRequestData: { nativeThreeDS: "disabled" as const },
  };
  if (source.saved) {
    return {
      shopperInteraction: "ContAuth",
      recurringProcessingModel: "CardOnFile",
      authenticationData: authentication,
    };
  }
  if (!request.savePaymentMethod) {
    return {
      shopperInteraction: "Ecommerce",
      authenticationData: authentication,
    };
  }
  return {
    shopperInteraction: "Ecommerce",
    recurringProcessingModel: account.recurringProcessingModel,
    storePaymentMethod: true,
    authenticationData: { ...authentication, attemptAuthentication: "always" },
  };
}

function failureOf(answer: AdyenPayment): PaymentFailure {
  const code = answer.refusalReasonCode;
  const fallback =
    answer.resultCode === "Error" ? "processing_error" : "declined";
  const failure: PaymentFailure = {
    code: FAILURE_BY_REFUSAL.get(code ?? "") ?? fallback,
    message: answer.refusalReason ?? `Adyen answered ${answer.resultCode}`,
  };
  if (code) failure.providerCode = code;
  return failure;
}

function absentPayer(resultCode: string): PaymentFailure {
  return {
    code: "authentication_failed",
    message:
      "Adyen asked the payer to act on an off-session payment, and no payer is present",
    providerCode: resultCode,
  };
}

function savedBy(
  request: PaymentRequest,
  source: Source,
  answer: AdyenPayment,
): string | null {
  if (source.saved) return MethodId(source.saved);
  const stored = answer.additionalData?.["tokenization.storedPaymentMethodId"];
  const isKnown =
    request.savePaymentMethod && request.customer && source.type === CARD;
  if (!isKnown || !IsText(stored)) return null;
  return MethodId({ customer: request.customer ?? "", type: CARD, stored });
}

function outcomeOf(
  answer: AdyenPayment,
  isOffSession: boolean,
): PaymentChange & { authorisation: AuthorisationState } {
  const state = STATE_BY_RESULT.get(answer.resultCode);
  if (state === "refused") {
    return { authorisation: state, failure: failureOf(answer) };
  }
  if (state) return { authorisation: state };
  const { action, resultCode } = answer;
  const redirectUrl = action?.type === REDIRECT ? action.url : undefined;
  if (isOffSession && (redirectUrl || NEEDS_PAYER.has(resultCode))) {
    return { authorisation: "refused", failure: absentPayer(resultCode) };
  }
  return redirectUrl
    ? { authorisation: "open", redirectUrl }
    : { authorisation: "received" };
}

function answered(
  request: PaymentRequest,
  source: Source,
  answer: AdyenPayment,
): (current: PaymentRecord) => PaymentChange | undefined {
  const { authorisation, ...facts } = outcomeOf(
    answer,
    Boolean(request.offSession),
  );
  const { failure = null } = facts;
  const paymentMethod = savedBy(request, source, answer);
  const pspReference = answer.pspReference ?? null;
  return (current) =>
    Authorisation(current, authorisation, {
      ...facts,
      paymentMethod,
      pspReference,
    }) ?? {
      failure: current.failure ?? failure,
      paymentMethod: current.paymentMethod ?? paymentMethod,
    };
}

export async function CreatePayment(
  request: PaymentRequest,
  idempotencyKey: string,
  provider?: string,
): Promise<Payment> {
  assertConsistent(request);
  const account = GetAccount(provider);
  const source = sourceOf(request);
  const owner = request.customer ?? source.saved?.customer;
  const draft = DraftOf(
    account,
    owner ? { ...request, customer: owner } : request,
    idempotencyKey,
    false,
  );
  const made = await FindAnswered(draft);
  if (made) return ToPayment(made);
  const customer = owner ? await RequireCustomer(account, owner) : undefined;
  const body: AdyenPaymentRequest = {
    ...source.input,
    ...CommonFields(account, draft, customer),
    ...interaction(account, request, source),
    returnUrl: request.returnUrl ?? UNVISITED_RETURN_URL,
    redirectToIssuerMethod: "GET",
  };
  const methodName = source.saved ? MethodId(source.saved) : UNNAMED_METHOD;
  const record = await CreateOnce(draft, async ({ _id }) => {
    const answer = await TranslatingMethod(methodName, () =>
      account.client.send(
        { method: "POST", path: "/payments", body, idempotencyKey: _id },
        IsAdyenPayment,
      ),
    );
    return answered(request, source, answer);
  });
  return ToPayment(record);
}

export async function GetPayment(
  id: string,
  provider?: string,
): Promise<Payment> {
  return ToPayment(await RequirePayment(GetAccount(provider), id));
}

function captureValue(
  record: PaymentRecord,
  amount: Amount | undefined,
): number {
  const status = StatusOf(record);
  if (status !== "authorized") {
    throw new InvalidPaymentStateError(
      `Only an authorized payment can be captured; this one is ${status}`,
      status,
    );
  }
  const value = amount?.value ?? record.amount.value;
  const currency = amount?.currency.toUpperCase() ?? record.amount.currency;
  const isWithin = value > 0 && value <= record.amount.value;
  if (!isWithin || currency !== record.amount.currency) {
    throw new InvalidPaymentStateError(
      `Cannot capture ${value} ${currency} of an authorization of ${record.amount.value} ${record.amount.currency}`,
      status,
    );
  }
  return value;
}

export async function CapturePayment(
  id: string,
  idempotencyKey: string,
  amount?: Amount,
  provider?: string,
): Promise<Payment> {
  const account = GetAccount(provider);
  const record = await RequirePayment(account, id);
  const modification = HashId(account.name, "capture", id, idempotencyKey);
  const sent = await Modify(account, record, {
    id: modification,
    kind: "capture",
    amount,
    plan: (current) => ({
      value: captureValue(current, amount),
      state: "requested",
    }),
    fields: ({ value }) => ({
      amount: ToAdyenAmount({ value, currency: record.amount.currency }),
    }),
  });
  return ToPayment(await AwaitSettlement(account, sent, modification));
}

function isAwaitingAuthorisation(record: PaymentRecord): boolean {
  return (
    record.pspReference === null ||
    record.authorisation === "open" ||
    record.authorisation === "unanswered"
  );
}

function assertCancelable(record: PaymentRecord): void {
  const status = StatusOf(record);
  const isMoving = record.modifications.some(
    ({ kind, state }) => kind !== "refund" && state === "requested",
  );
  if (!isMoving && !isTerminalPaymentStatus(status)) return;
  throw new InvalidPaymentStateError(
    isMoving
      ? "The payment is already being captured or canceled"
      : `A ${status} payment cannot be canceled`,
    status,
  );
}

export async function CancelPayment(
  id: string,
  idempotencyKey: string,
  provider?: string,
): Promise<Payment> {
  const account = GetAccount(provider);
  const record = await RequirePayment(account, id);
  const modification = HashId(account.name, "cancel", id, idempotencyKey);
  const sent = await Modify(account, record, {
    id: modification,
    kind: "cancel",
    plan: (current) => {
      assertCancelable(current);
      return {
        value: current.amount.value,
        state: isAwaitingAuthorisation(current) ? "succeeded" : "requested",
      };
    },
    fields: () => ({}),
  });
  return ToPayment(await AwaitSettlement(account, sent, modification));
}
