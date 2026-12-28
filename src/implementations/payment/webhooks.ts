import type {
  PaymentEvent,
  PaymentEventType,
  WebhookRequest,
} from "@antelopejs/interface-payment";
import { Logging } from "@antelopejs/interface-core/logging";

import { Translating } from "./errors";
import { HashId, RecordOf } from "./ids";
import { type Account, GetAccount } from "./accounts";
import { IsAdyenModification } from "./adyen-types";
import { type Notice, ReadNotice } from "./notifications";
import {
  Authorisation,
  FindModification,
  IsCanceled,
  IsPageOpen,
  MadeElsewhere,
  StatusOf,
  ToPayment,
  ToRefund,
  WithModification,
} from "./ledger";
import {
  ChangePayment,
  FindPaymentByPspReference,
  LoadPayment,
  type Modification,
  type ModificationKind,
  type ModificationState,
  type PaymentChange,
  type PaymentRecord,
} from "./records";

interface Reading {
  change?: PaymentChange;
  type?: PaymentEventType;
  refund?: string;
}

type Reader = (record: PaymentRecord, notice: Notice) => Reading;

interface Settlement {
  change: PaymentChange;
  settled: string;
}

const PENDING = "payment.pending";

function modificationOf(
  record: PaymentRecord,
  kind: ModificationKind,
  notice: Notice,
): Modification {
  const { pspReference } = notice;
  const ofKind = record.modifications.filter((each) => each.kind === kind);
  const unanswered = ofKind.filter(
    (each) => each.state === "requested" && !each.pspReference,
  );
  return (
    ofKind.find((each) => each.pspReference === pspReference) ??
    unanswered.find((each) => notice.merchantReference.startsWith(each.id)) ??
    unanswered.find(
      (each) => kind === "cancel" || each.value === notice.amount.value,
    ) ??
    MadeElsewhere(record, {
      kind,
      value: notice.amount.value,
      pspReference,
      state: "requested",
    })
  );
}

function settle(
  record: PaymentRecord,
  kind: ModificationKind,
  notice: Notice,
  state: ModificationState,
): Settlement {
  const found = modificationOf(record, kind, notice);
  const { pspReference } = notice;
  return {
    change: WithModification(record, { ...found, pspReference, state }),
    settled: found.id,
  };
}

function coversPrice(record: PaymentRecord, { amount }: Notice): boolean {
  return (
    amount.currency === record.amount.currency &&
    amount.value >= record.amount.value
  );
}

function readPaid(
  record: PaymentRecord,
  facts: Pick<PaymentChange, "isSplit" | "pspReference">,
): Reading {
  const change = Authorisation(record, "authorised", facts);
  if (IsCanceled({ ...record, authorisation: "authorised" })) return { change };
  return {
    change,
    type: record.isCapturedAutomatically
      ? "payment.succeeded"
      : "payment.authorized",
  };
}

function canStillBePaid(record: PaymentRecord, notice: Notice): boolean {
  if (!record.isHosted) return false;
  const pendingAttempts = record.deliveries.filter(({ event }) =>
    event.startsWith(PENDING),
  );
  return (
    IsPageOpen(record) ||
    pendingAttempts.length !== 1 ||
    pendingAttempts[0].event !== eventId(PENDING, notice)
  );
}

function readAuthorisation(record: PaymentRecord, notice: Notice): Reading {
  const { pspReference } = notice;
  if (notice.isSuccess) {
    if (coversPrice(record, notice)) return readPaid(record, { pspReference });
    return record.authorisation === "authorised"
      ? {}
      : { change: { pspReference } };
  }
  if (canStillBePaid(record, notice) || IsCanceled(record)) return {};
  const change = Authorisation(record, "refused", { pspReference });
  const isRefused = Boolean(change) || record.authorisation === "refused";
  return isRefused ? { change, type: "payment.failed" } : {};
}

function readPending(record: PaymentRecord, notice: Notice): Reading {
  if (!notice.isSuccess) return {};
  const { pspReference } = notice;
  return {
    change: Authorisation(record, "received", { pspReference }),
    type: PENDING,
  };
}

function readClosedOffer(record: PaymentRecord): Reading {
  if (IsPageOpen(record)) return {};
  const change = Authorisation(record, "canceled");
  const isClosed = Boolean(change) || record.authorisation === "canceled";
  return isClosed ? { change, type: "payment.canceled" } : {};
}

/**
 * Adyen closes an order with success once its payments cover the full amount,
 * and otherwise returns them itself:
 * https://docs.adyen.com/online-payments/partial-payments. It does not say what
 * the amount of this notice counts, so nothing here depends on it.
 */
function readClosedOrder(record: PaymentRecord, notice: Notice): Reading {
  return notice.isSuccess
    ? readPaid(record, { isSplit: true })
    : readClosedOffer(record);
}

/** A refused capture or cancel is news only while the funds are still held. */
function readRefusal(
  record: PaymentRecord,
  kind: ModificationKind,
  notice: Notice,
): Reading {
  const { change } = settle(record, kind, notice, "refused");
  const isHeld = StatusOf({ ...record, ...change }) === "authorized";
  return isHeld ? { change, type: "payment.authorized" } : { change };
}

function readCapture(record: PaymentRecord, notice: Notice): Reading {
  return notice.isSuccess
    ? {
        change: settle(record, "capture", notice, "succeeded").change,
        type: "payment.succeeded",
      }
    : readRefusal(record, "capture", notice);
}

function readFailedCapture(record: PaymentRecord, notice: Notice): Reading {
  return {
    change: settle(record, "capture", notice, "reversed").change,
    type: "payment.failed",
  };
}

function readCancellation(record: PaymentRecord, notice: Notice): Reading {
  return notice.isSuccess
    ? {
        change: settle(record, "cancel", notice, "succeeded").change,
        type: "payment.canceled",
      }
    : readRefusal(record, "cancel", notice);
}

function readExpiry(record: PaymentRecord, notice: Notice): Reading {
  const status = StatusOf(record);
  if (status === "succeeded" || status === "failed") return {};
  return {
    change: settle(record, "cancel", notice, "succeeded").change,
    type: "payment.canceled",
  };
}

function refundReader(outcome?: ModificationState): Reader {
  return (record, notice) => {
    const state = outcome ?? (notice.isSuccess ? "succeeded" : "refused");
    const { change, settled } = settle(record, "refund", notice, state);
    return {
      change,
      type: state === "succeeded" ? "refund.succeeded" : "refund.failed",
      refund: settled,
    };
  };
}

const openDispute: Reader = () => ({ type: "dispute.opened" });

/** https://docs.adyen.com/development-resources/webhooks/webhook-types. */
const READERS = new Map<string, Reader>([
  ["AUTHORISATION", readAuthorisation],
  ["CANCELLATION", readCancellation],
  ["CANCEL_OR_REFUND", () => ({})],
  ["CAPTURE", readCapture],
  ["CAPTURE_FAILED", readFailedCapture],
  ["CHARGEBACK", openDispute],
  ["EXPIRE", readExpiry],
  ["NOTIFICATION_OF_CHARGEBACK", openDispute],
  ["OFFER_CLOSED", readClosedOffer],
  ["ORDER_CLOSED", readClosedOrder],
  ["PENDING", readPending],
  ["REFUND", refundReader()],
  ["REFUNDED_REVERSED", refundReader("reversed")],
  ["REFUND_FAILED", refundReader("reversed")],
  ["TECHNICAL_CANCEL", readCancellation],
]);

async function findPayment(
  account: Account,
  notice: Notice,
): Promise<PaymentRecord | undefined> {
  const id = RecordOf(notice.merchantReference);
  const named = id && (await LoadPayment(account.name, id));
  if (named) return named;
  const pspReference = notice.originalReference || notice.pspReference;
  return FindPaymentByPspReference(account.name, pspReference);
}

/**
 * One occurrence keeps one identifier: a delivery sent again repeats it, and so
 * do the several notifications a dispute sends under one reference.
 */
function eventId(type: PaymentEventType, notice: Notice): string {
  return `${type}:${notice.pspReference}`;
}

async function apply(
  record: PaymentRecord,
  notice: Notice,
  read: Reader,
): Promise<{ record: PaymentRecord; reading: Reading }> {
  let reading: Reading = {};
  const updated = await ChangePayment(record, (current) => {
    reading = read(current, notice);
    const { change, type } = reading;
    const event = type && eventId(type, notice);
    const isKnown = current.deliveries.some((each) => each.event === event);
    if (!event || isKnown) return change;
    return {
      ...change,
      deliveries: [...current.deliveries, { event, at: Date.now() }],
    };
  });
  return { record: updated, reading };
}

function reportPart(record: PaymentRecord, notice: Notice): void {
  const isPart =
    notice.eventCode === "AUTHORISATION" &&
    notice.isSuccess &&
    !coversPrice(record, notice);
  if (!isPart || record.authorisation === "authorised" || IsCanceled(record)) {
    return;
  }
  const { amount, pspReference } = notice;
  Logging.Warn(
    `adyen: ${pspReference} authorized ${amount.value} ${amount.currency} of the ${record.amount.value} ${record.amount.currency} of payment ${record._id}, which counts as paid when Adyen sends ORDER_CLOSED. If that does not arrive, look for the payment in the Customer Area`,
  );
}

function wasCanceledUnpaid(record: PaymentRecord): boolean {
  return record.modifications.some(
    ({ kind, pspReference, state }) =>
      kind === "cancel" && state === "succeeded" && !pspReference,
  );
}

function reportRefusedReversal(record: PaymentRecord, notice: Notice): void {
  const isRefused =
    notice.eventCode === "CANCEL_OR_REFUND" && !notice.isSuccess;
  if (!isRefused || !wasCanceledUnpaid(record)) return;
  Logging.Warn(
    `adyen: Adyen refused to reverse ${notice.originalReference}, which was paid after payment ${record._id} was canceled. The payer has not been refunded: return the money in the Customer Area`,
  );
}

/**
 * What a payer paid with, once a notice says they did. Reversing one payment of
 * a paid order returns the whole order:
 * https://docs.adyen.com/online-payments/partial-payments#cancel-completed-order.
 */
function paidWith(record: PaymentRecord, notice: Notice): string | null {
  if (!notice.isSuccess) return null;
  if (notice.eventCode === "ORDER_CLOSED") return record.pspReference;
  return notice.eventCode === "AUTHORISATION" ? notice.pspReference : null;
}

async function reverseIfCanceled(
  account: Account,
  record: PaymentRecord,
  notice: Notice,
): Promise<void> {
  const payment = paidWith(record, notice);
  if (!payment || !wasCanceledUnpaid(record)) return;
  await Translating(() =>
    account.client.send(
      {
        method: "POST",
        path: `/payments/${payment}/reversals`,
        body: {
          merchantAccount: account.merchantAccount,
          reference: record._id,
        },
        idempotencyKey: HashId(account.name, "reversal", payment),
      },
      IsAdyenModification,
    ),
  );
}

function subject(
  record: PaymentRecord,
  notice: Notice,
  { type, refund }: Reading,
): Pick<PaymentEvent, "dispute" | "payment" | "refund"> {
  const refunded = refund && FindModification(record, refund);
  if (refunded) return { refund: ToRefund(record, refunded) };
  if (type !== "dispute.opened") return { payment: ToPayment(record) };
  const at = record.deliveries.find(
    ({ event }) => event === eventId(type, notice),
  );
  return {
    dispute: {
      id: notice.pspReference,
      payment: record._id,
      amount: notice.amount,
      createdAt: at?.at ?? Date.now(),
    },
  };
}

export async function VerifyWebhook(
  request: WebhookRequest,
  provider?: string,
): Promise<PaymentEvent | undefined> {
  const account = GetAccount(provider);
  const notice = ReadNotice(request.body, account.webhookHmacKeys);
  const read = READERS.get(notice.eventCode);
  if (!read || notice.merchantAccount !== account.merchantAccount) {
    return undefined;
  }
  const found = await findPayment(account, notice);
  if (!found) return undefined;
  const { record, reading } = await apply(found, notice, read);
  reportPart(record, notice);
  reportRefusedReversal(record, notice);
  await reverseIfCanceled(account, record, notice);
  const { type } = reading;
  if (!type) return undefined;
  const id = eventId(type, notice);
  const first = record.deliveries.find(({ event }) => event === id);
  return {
    ...subject(record, notice, reading),
    id,
    type,
    createdAt: first?.at ?? Date.now(),
  };
}
