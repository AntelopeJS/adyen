import {
  type Payment,
  type PaymentFailure,
  type PaymentStatus,
  type Refund,
  type RefundStatus,
} from "@antelopejs/interface-payment";

import { HashId, ModificationReference } from "./ids";
import type {
  AuthorisationState,
  Modification,
  ModificationKind,
  ModificationState,
  PaymentChange,
  PaymentRecord,
} from "./records";

/**
 * Notifications repeat and arrive out of order, so a state only ever moves to a
 * higher rank and the order of arrival does not matter. A refusal and a
 * cancellation both end a payment, so neither replaces the other.
 */
const AUTHORISATION_RANK: Record<AuthorisationState, number> = {
  unanswered: 0,
  open: 1,
  received: 2,
  refused: 3,
  canceled: 3,
  authorised: 4,
};

const MODIFICATION_RANK: Record<ModificationState, number> = {
  requested: 0,
  refused: 1,
  succeeded: 2,
  reversed: 3,
};

const REFUND_STATUS: Record<ModificationState, RefundStatus> = {
  requested: "pending",
  refused: "failed",
  succeeded: "succeeded",
  reversed: "failed",
};

const UNEXPLAINED_REFUSAL: PaymentFailure = {
  code: "declined",
  message:
    "Adyen reported the payment as refused; the reason is on the payment in the Customer Area",
};

const REVERSED_CAPTURE: PaymentFailure = {
  code: "processing_error",
  message: "The card scheme or the issuer rejected the capture",
  providerCode: "CAPTURE_FAILED",
};

const REFUND_FAILURES: Partial<Record<ModificationState, PaymentFailure>> = {
  refused: {
    code: "processing_error",
    message:
      "Adyen refused the refund; the reason is on the payment in the Customer Area",
    providerCode: "REFUND",
  },
  reversed: {
    code: "processing_error",
    message: "The refund was sent, then rejected or returned",
    providerCode: "REFUND_FAILED",
  },
};

export function FindModification(
  record: PaymentRecord,
  id: string,
): Modification | undefined {
  return record.modifications.find((each) => each.id === id);
}

function has(
  record: PaymentRecord,
  kind: ModificationKind,
  state: ModificationState,
): boolean {
  return record.modifications.some(
    (each) => each.kind === kind && each.state === state,
  );
}

function total(
  record: PaymentRecord,
  kind: ModificationKind,
  states: ModificationState[],
): number {
  return record.modifications
    .filter((each) => each.kind === kind && states.includes(each.state))
    .reduce((sum, each) => sum + each.value, 0);
}

export function IsCanceled(record: PaymentRecord): boolean {
  return (
    record.authorisation === "canceled" || has(record, "cancel", "succeeded")
  );
}

function isCaptured(record: PaymentRecord): boolean {
  if (record.authorisation !== "authorised") return false;
  if (has(record, "capture", "succeeded")) return true;
  return (
    record.isCapturedAutomatically &&
    !IsCanceled(record) &&
    !has(record, "capture", "reversed")
  );
}

function capturedValue(record: PaymentRecord): number {
  if (!isCaptured(record)) return 0;
  return record.isCapturedAutomatically
    ? record.amount.value
    : total(record, "capture", ["succeeded"]);
}

export function RefundableValue(record: PaymentRecord): number {
  return (
    capturedValue(record) - total(record, "refund", ["requested", "succeeded"])
  );
}

export function IsPageOpen(record: PaymentRecord): boolean {
  return record.isHosted && Date.now() < (record.expiresAt ?? 0);
}

function authorisedStatus(record: PaymentRecord): PaymentStatus {
  if (has(record, "capture", "reversed")) return "failed";
  const isMoving =
    has(record, "capture", "requested") || has(record, "cancel", "requested");
  return isMoving ? "pending" : "authorized";
}

export function StatusOf(record: PaymentRecord): PaymentStatus {
  if (isCaptured(record)) return "succeeded";
  if (IsCanceled(record)) return "canceled";
  switch (record.authorisation) {
    case "authorised":
      return authorisedStatus(record);
    case "refused":
      return "failed";
    case "open":
      return record.isHosted && !IsPageOpen(record)
        ? "canceled"
        : "requires_action";
    default:
      return "pending";
  }
}

export function Authorisation(
  record: PaymentRecord,
  state: AuthorisationState,
  facts: Omit<PaymentChange, "authorisation" | "modifications"> = {},
): PaymentChange | undefined {
  const isAhead =
    AUTHORISATION_RANK[state] > AUTHORISATION_RANK[record.authorisation];
  return isAhead ? { ...facts, authorisation: state } : undefined;
}

export function WithModification(
  record: PaymentRecord,
  next: Modification,
): PaymentChange {
  const known = FindModification(record, next.id);
  if (!known) return { modifications: [...record.modifications, next] };
  const isBehind =
    MODIFICATION_RANK[next.state] < MODIFICATION_RANK[known.state];
  const kept = isBehind ? { ...next, state: known.state } : next;
  return {
    modifications: record.modifications.map((each) =>
      each.id === next.id ? kept : each,
    ),
  };
}

/** A modification Adyen reported and this module did not ask for. */
export function MadeElsewhere(
  record: PaymentRecord,
  facts: Pick<Modification, "kind" | "state" | "value"> & {
    pspReference: string;
  },
): Modification {
  return {
    ...facts,
    id: HashId(record.account, facts.kind, facts.pspReference),
    createdAt: Date.now(),
    metadata: null,
  };
}

/**
 * Sets the reference Adyen answered a modification with. A webhook that came
 * before the answer was matched by its amount, so it may have settled the wrong
 * modification: what each reference settled moves to the one that owns it.
 */
export function WithAnswer(
  record: PaymentRecord,
  id: string,
  pspReference: string,
): PaymentChange | undefined {
  const own = FindModification(record, id);
  if (!own || own.pspReference === pspReference) return undefined;
  const { kind, value } = own;
  const holder = record.modifications.find(
    (each) => each.kind === kind && each.pspReference === pspReference,
  );
  const isElsewhere = holder?.id === HashId(record.account, kind, pspReference);
  const unsettled = own.pspReference ? "requested" : own.state;
  const answered = { ...own, pspReference, state: holder?.state ?? unsettled };
  const modifications = record.modifications
    .filter((each) => !isElsewhere || each !== holder)
    .map((each) => {
      if (each === own) return answered;
      if (each !== holder) return each;
      return { ...each, pspReference: own.pspReference, state: own.state };
    });
  if (own.pspReference && (!holder || isElsewhere)) {
    const { pspReference: displaced, state } = own;
    modifications.push(
      MadeElsewhere(record, { kind, value, state, pspReference: displaced }),
    );
  }
  return { modifications };
}

function failureOf(record: PaymentRecord): PaymentFailure {
  if (has(record, "capture", "reversed")) return REVERSED_CAPTURE;
  return record.failure ?? UNEXPLAINED_REFUSAL;
}

export function ToPayment(record: PaymentRecord): Payment {
  const { currency } = record.amount;
  const status = StatusOf(record);
  const payment: Payment = {
    id: record._id,
    amount: record.amount,
    amountCaptured: { value: capturedValue(record), currency },
    amountRefunded: {
      value: total(record, "refund", ["succeeded"]),
      currency,
    },
    status,
    reference: record.reference,
    createdAt: record.createdAt,
  };
  if (record.customer) payment.customer = record.customer;
  if (record.paymentMethod) payment.paymentMethod = record.paymentMethod;
  if (record.metadata) payment.metadata = record.metadata;
  if (status === "failed") payment.failure = failureOf(record);
  if (status === "requires_action" && record.redirectUrl) {
    payment.redirectUrl = record.redirectUrl;
  }
  return payment;
}

export function ToRefund(
  record: PaymentRecord,
  modification: Modification,
): Refund {
  const refund: Refund = {
    id: ModificationReference(modification.id, record._id),
    payment: record._id,
    amount: { value: modification.value, currency: record.amount.currency },
    status: REFUND_STATUS[modification.state],
    createdAt: modification.createdAt,
  };
  const failure = REFUND_FAILURES[modification.state];
  if (failure) refund.failure = failure;
  if (modification.metadata) refund.metadata = modification.metadata;
  return refund;
}
