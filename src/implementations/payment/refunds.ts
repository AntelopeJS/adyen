import {
  InvalidPaymentStateError,
  PaymentNotFoundError,
  type Refund,
  type RefundReason,
  type RefundRequest,
} from "@antelopejs/interface-payment";

import { GetAccount } from "./accounts";
import { ToAdyenAmount } from "./currency";
import { HashId, ModificationReference, RecordOf } from "./ids";
import { Modify, RequirePayment } from "./modifications";
import { LoadPayment, type PaymentRecord } from "./records";
import {
  FindModification,
  RefundableValue,
  StatusOf,
  ToRefund,
} from "./ledger";

const ADYEN_REASON: Record<RefundReason, string> = {
  duplicate: "DUPLICATE",
  fraudulent: "FRAUD",
  other: "OTHER",
  requested_by_customer: "CUSTOMER REQUEST",
};

function refundValue(record: PaymentRecord, request: RefundRequest): number {
  const refundable = RefundableValue(record);
  const value = request.amount?.value ?? refundable;
  const currency =
    request.amount?.currency.toUpperCase() ?? record.amount.currency;
  const isWithin = value > 0 && value <= refundable;
  if (!isWithin || currency !== record.amount.currency) {
    throw new InvalidPaymentStateError(
      `Cannot refund ${value} ${currency}: ${refundable} ${record.amount.currency} of this payment can be refunded`,
      StatusOf(record),
    );
  }
  return value;
}

function refundOf(record: PaymentRecord, id: string): Refund {
  const refund = FindModification(record, id);
  if (refund?.kind !== "refund") {
    throw new PaymentNotFoundError(
      ModificationReference(id, record._id),
      "refund",
    );
  }
  return ToRefund(record, refund);
}

export async function RefundPayment(
  request: RefundRequest,
  idempotencyKey: string,
  provider?: string,
): Promise<Refund> {
  const account = GetAccount(provider);
  const record = await RequirePayment(account, request.payment);
  const id = HashId(account.name, "refund", record._id, idempotencyKey);
  const { currency } = record.amount;
  const refunded = await Modify(account, record, {
    id,
    kind: "refund",
    amount: request.amount,
    plan: (current) => ({
      value: refundValue(current, request),
      state: "requested",
      metadata: request.metadata ?? null,
    }),
    fields: ({ value }) => ({
      amount: ToAdyenAmount({ value, currency }),
      ...(request.reason && {
        merchantRefundReason: ADYEN_REASON[request.reason],
      }),
    }),
  });
  return refundOf(refunded, id);
}

/** Adyen has no call that reads a refund: this is what its webhooks have said. */
export async function GetRefund(
  id: string,
  provider?: string,
): Promise<Refund> {
  const payment = RecordOf(id);
  const record =
    payment && (await LoadPayment(GetAccount(provider).name, payment));
  if (!record || !payment) throw new PaymentNotFoundError(id, "refund");
  return refundOf(record, id.slice(0, -payment.length - 1));
}
