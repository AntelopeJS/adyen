import { setTimeout as delay } from "node:timers/promises";
import {
  type Amount,
  InvalidPaymentStateError,
  PaymentNotFoundError,
} from "@antelopejs/interface-payment";

import type { Account } from "./accounts";
import { AssertReplayable, AssertSameAmount } from "./creation";
import { ModificationReference } from "./ids";
import {
  type AdyenModificationFields,
  IsAdyenModification,
} from "./adyen-types";
import { IsDefinitiveRefusal, TranslateError } from "./errors";
import {
  FindModification,
  StatusOf,
  WithAnswer,
  WithModification,
} from "./ledger";
import {
  ChangePayment,
  LoadPayment,
  type Modification,
  type ModificationKind,
  type PaymentRecord,
} from "./records";

const FIRST_POLL_MS = 20;
const LAST_POLL_MS = 500;

const PATHS: Record<ModificationKind, string> = {
  capture: "captures",
  cancel: "cancels",
  refund: "refunds",
};

type Plan = Pick<Modification, "value" | "state"> &
  Partial<Pick<Modification, "metadata">>;

export interface ModificationRequest {
  id: string;
  kind: ModificationKind;
  /** What the caller asked for. Without one, a replay keeps the first amount. */
  amount?: Amount;
  plan: (current: PaymentRecord) => Plan;
  fields: (planned: Modification) => AdyenModificationFields;
}

export async function RequirePayment(
  account: Account,
  id: string,
): Promise<PaymentRecord> {
  const record = await LoadPayment(account.name, id);
  if (!record) throw new PaymentNotFoundError(id, "payment");
  return record;
}

async function refuse(
  record: PaymentRecord,
  modification: Modification,
): Promise<PaymentRecord> {
  return ChangePayment(record, (current) => {
    const known = FindModification(current, modification.id);
    return known && WithModification(current, { ...known, state: "refused" });
  });
}

async function submit(
  account: Account,
  record: PaymentRecord,
  modification: Modification,
  fields: AdyenModificationFields,
): Promise<PaymentRecord> {
  const { id, kind } = modification;
  try {
    const { pspReference } = await account.client.send(
      {
        method: "POST",
        path: `/payments/${record.pspReference}/${PATHS[kind]}`,
        body: {
          ...fields,
          merchantAccount: account.merchantAccount,
          reference: ModificationReference(id, record._id),
        },
        idempotencyKey: id,
      },
      IsAdyenModification,
    );
    return await ChangePayment(record, (current) =>
      WithAnswer(current, id, pspReference),
    );
  } catch (error) {
    if (!IsDefinitiveRefusal(error)) throw TranslateError(error);
    const refused = await refuse(record, modification);
    throw new InvalidPaymentStateError(
      `Adyen refused the ${kind}: ${error.message}`,
      StatusOf(refused),
      error.errorCode,
    );
  }
}

export async function Modify(
  account: Account,
  record: PaymentRecord,
  request: ModificationRequest,
): Promise<PaymentRecord> {
  const { id, kind } = request;
  if (record.isSplit) {
    throw new InvalidPaymentStateError(
      `The payer split this payment over several methods, and Adyen takes a ${kind} for each part alone: make it in the Customer Area, and its webhooks update this payment`,
      StatusOf(record),
      "split_payment",
    );
  }
  const reserved = await ChangePayment(record, (current) => {
    const known = FindModification(current, id);
    if (known) {
      const { currency } = current.amount;
      const made = { value: known.value, currency };
      if (request.amount) AssertSameAmount(made, request.amount);
      return undefined;
    }
    const planned: Modification = {
      id,
      kind,
      pspReference: null,
      createdAt: Date.now(),
      metadata: null,
      ...request.plan(current),
    };
    request.fields(planned);
    return WithModification(current, planned);
  });
  const own = FindModification(reserved, id);
  if (!own || own.state !== "requested" || own.pspReference) return reserved;
  AssertReplayable(own.createdAt);
  return submit(account, reserved, own, request.fields(own));
}

export async function AwaitSettlement(
  account: Account,
  record: PaymentRecord,
  id: string,
): Promise<PaymentRecord> {
  const deadline = Date.now() + account.settleTimeoutMs;
  let current = record;
  let pause = FIRST_POLL_MS;
  while (
    FindModification(current, id)?.state === "requested" &&
    Date.now() < deadline
  ) {
    await delay(pause);
    pause = Math.min(pause * 2, LAST_POLL_MS);
    current = await RequirePayment(account, record._id);
  }
  const settled = FindModification(current, id);
  if (settled?.state === "refused") {
    throw new InvalidPaymentStateError(
      `Adyen refused the ${settled.kind}; the reason is on the payment in the Customer Area`,
      StatusOf(current),
      "refused",
    );
  }
  return current;
}
