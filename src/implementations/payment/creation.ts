import {
  type Amount,
  CustomerNotFoundError,
  PaymentError,
} from "@antelopejs/interface-payment";

import { ToAdyenAmount } from "./currency";
import { type Account, NewId } from "./accounts";
import type { AdyenCreation } from "./adyen-types";
import { PaymentReference } from "./ids";
import {
  ChangePayment,
  type CustomerRecord,
  LoadCustomer,
  LoadPayment,
  OpenPayment,
  type PaymentChange,
  type PaymentRecord,
} from "./records";

/**
 * Adyen keeps an idempotency key for at least seven days:
 * https://docs.adyen.com/development-resources/api-idempotency.
 */
const REPLAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface CreationRequest {
  amount: Amount;
  reference: string;
  authorizeOnly?: boolean;
  customer?: string;
  savePaymentMethod?: boolean;
  metadata?: Record<string, string>;
}

export type PaymentDraft = Omit<PaymentRecord, "revision">;

export function DraftOf(
  account: Account,
  request: CreationRequest,
  idempotencyKey: string,
  isHosted: boolean,
): PaymentDraft {
  const { amount, reference } = request;
  return {
    _id: NewId(account, isHosted ? "checkout" : "payment", idempotencyKey),
    account: account.name,
    amount: { value: amount.value, currency: amount.currency.toUpperCase() },
    reference,
    customer: request.customer ?? null,
    paymentMethod: null,
    metadata: request.metadata ?? null,
    isHosted,
    isCapturedAutomatically: !request.authorizeOnly,
    isSplit: false,
    authorisation: "unanswered",
    failure: null,
    pspReference: null,
    redirectUrl: null,
    expiresAt: null,
    modifications: [],
    deliveries: [],
    createdAt: Date.now(),
  };
}

export function AssertReplayable(createdAt: number): void {
  if (Date.now() - createdAt < REPLAY_WINDOW_MS) return;
  throw new PaymentError(
    "Adyen never answered this request, and it is too old to repeat safely: look for it in the Customer Area before using a new idempotency key",
    "replay_window_expired",
  );
}

export function AssertSameAmount(known: Amount, asked: Amount): void {
  const isSame =
    known.value === asked.value &&
    known.currency === asked.currency.toUpperCase();
  if (!isSame) throw reusedKey("amount");
}

function reusedKey(what: "amount" | "payment"): PaymentError {
  return new PaymentError(
    `This idempotency key was already used for another ${what}`,
    "idempotency_key_reused",
  );
}

function assertSameRequest(record: PaymentRecord, draft: PaymentDraft): void {
  AssertSameAmount(record.amount, draft.amount);
  if (record.reference !== draft.reference) throw reusedKey("payment");
}

/**
 * What a replayed key already made. It is looked up before the customer, who may
 * have been deleted since.
 */
export async function FindAnswered(
  draft: PaymentDraft,
): Promise<PaymentRecord | undefined> {
  const record = await LoadPayment(draft.account, draft._id);
  if (!record) return undefined;
  assertSameRequest(record, draft);
  return record.authorisation === "unanswered" ? undefined : record;
}

export async function CreateOnce(
  draft: PaymentDraft,
  send: (
    record: PaymentRecord,
  ) => Promise<(current: PaymentRecord) => PaymentChange | undefined>,
): Promise<PaymentRecord> {
  const record = await OpenPayment(draft);
  assertSameRequest(record, draft);
  if (record.authorisation !== "unanswered") return record;
  AssertReplayable(record.createdAt);
  return ChangePayment(record, await send(record));
}

export async function RequireCustomer(
  account: Account,
  id: string,
): Promise<CustomerRecord> {
  const customer = await LoadCustomer(account.name, id);
  if (!customer) throw new CustomerNotFoundError(id, "customer");
  return customer;
}

export function CommonFields(
  account: Account,
  record: PaymentRecord | PaymentDraft,
  customer: CustomerRecord | undefined,
): AdyenCreation {
  const fields: AdyenCreation = {
    merchantAccount: account.merchantAccount,
    amount: ToAdyenAmount(record.amount),
    reference: PaymentReference(record.reference, record._id),
  };
  if (record.isCapturedAutomatically) {
    fields.captureDelayHours = 0;
  } else {
    fields.additionalData = { manualCapture: "true" };
  }
  if (customer) fields.shopperReference = customer._id;
  if (customer?.email) fields.shopperEmail = customer.email;
  return fields;
}
