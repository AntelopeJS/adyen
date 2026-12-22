import type {
  PaymentEvent,
  PaymentEventType,
  WebhookRequest,
} from "@antelopejs/interface-payment";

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
      (each) => kind !== "refund" || each.value === notice.amount.value,
    ) ?? {
      id: HashId(record.account, kind, pspReference),
      kind,
      value: notice.amount.value,
      pspReference,
      state: "requested",
      createdAt: Date.now(),
      metadata: null,
    }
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

function readAuthorisation(record: PaymentRecord, notice: Notice): Reading {
  const { pspReference } = notice;
  if (notice.isSuccess) {
    const change = Authorisation(record, "authorised", { pspReference });
    if (IsCanceled({ ...record, authorisation: "authorised" })) {
      return { change };
    }
    return {
      change,
      type: record.isCapturedAutomatically
        ? "payment.succeeded"
        : "payment.authorized",
    };
  }
  if (record.isHosted) return {};
  const change = Authorisation(record, "refused", { pspReference });
  const isRefused = Boolean(change) || record.authorisation === "refused";
  return isRefused ? { change, type: "payment.failed" } : {};
}

function readPending(record: PaymentRecord, notice: Notice): Reading {
  if (!notice.isSuccess) return {};
  const { pspReference } = notice;
  return {
    change: Authorisation(record, "received", { pspReference }),
    type: "payment.pending",
  };
}

function readClosedOffer(record: PaymentRecord): Reading {
  if (IsPageOpen(record)) return {};
  const change = Authorisation(record, "canceled");
  const isClosed = Boolean(change) || record.authorisation === "canceled";
  return isClosed ? { change, type: "payment.canceled" } : {};
}

function readCapture(record: PaymentRecord, notice: Notice): Reading {
  return notice.isSuccess
    ? {
        change: settle(record, "capture", notice, "succeeded").change,
        type: "payment.succeeded",
      }
    : {
        change: settle(record, "capture", notice, "refused").change,
        type: "payment.authorized",
      };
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
    : {
        change: settle(record, "cancel", notice, "refused").change,
        type: "payment.authorized",
      };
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
  ["CAPTURE", readCapture],
  ["CAPTURE_FAILED", readFailedCapture],
  ["CHARGEBACK", openDispute],
  ["EXPIRE", readExpiry],
  ["NOTIFICATION_OF_CHARGEBACK", openDispute],
  ["OFFER_CLOSED", readClosedOffer],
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

async function reverseIfCanceled(
  account: Account,
  record: PaymentRecord,
  notice: Notice,
): Promise<void> {
  const isLate = notice.eventCode === "AUTHORISATION" && notice.isSuccess;
  if (!isLate || !IsCanceled(record)) return;
  const isCanceledHere = record.modifications.some(
    ({ kind, pspReference }) => kind === "cancel" && !pspReference,
  );
  if (!isCanceledHere) return;
  await Translating(() =>
    account.client.send(
      {
        method: "POST",
        path: `/payments/${notice.pspReference}/reversals`,
        body: {
          merchantAccount: account.merchantAccount,
          reference: record._id,
        },
        idempotencyKey: HashId(account.name, "reversal", record._id),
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
