import { randomUUID } from "node:crypto";
import { Schema } from "@antelopejs/interface-database";
import {
  type Amount,
  type PaymentFailure,
  PaymentError,
} from "@antelopejs/interface-payment";

export type AuthorisationState =
  | "unanswered"
  | "open"
  | "received"
  | "refused"
  | "canceled"
  | "authorised";

export type ModificationKind = "capture" | "cancel" | "refund";

export type ModificationState =
  | "requested"
  | "refused"
  | "succeeded"
  | "reversed";

export interface Modification {
  id: string;
  kind: ModificationKind;
  value: number;
  pspReference: string | null;
  state: ModificationState;
  createdAt: number;
  metadata: Record<string, string> | null;
}

/** The first time an event was verified. Adyen does not sign the event's date. */
interface Delivery {
  event: string;
  at: number;
}

export interface PaymentRecord {
  _id: string;
  revision: string;
  account: string;
  amount: Amount;
  reference: string;
  customer: string | null;
  paymentMethod: string | null;
  metadata: Record<string, string> | null;
  isHosted: boolean;
  isCapturedAutomatically: boolean;
  /** Paid by several Adyen payments. `pspReference` names one of them. */
  isSplit: boolean;
  authorisation: AuthorisationState;
  failure: PaymentFailure | null;
  pspReference: string | null;
  redirectUrl: string | null;
  expiresAt: number | null;
  modifications: Modification[];
  deliveries: Delivery[];
  createdAt: number;
}

export interface CustomerRecord {
  _id: string;
  revision: string;
  account: string;
  email: string | null;
  name: string | null;
  metadata: Record<string, string> | null;
  isDeleted: boolean;
}

interface Tables {
  payments: PaymentRecord;
  customers: CustomerRecord;
}

type Change<T> = Partial<Omit<T, "_id" | "revision">>;
export type PaymentChange = Change<PaymentRecord>;

const SCHEMA_ID = "adyen-payments";
const MAX_CONFLICTS = 50;

const schema = new Schema<Tables>(SCHEMA_ID, {
  payments: { fields: {}, indexes: { pspReference: {} } },
  customers: { fields: {}, indexes: {} },
});

const payments = () => schema.instance().table("payments");
const customers = () => schema.instance().table("customers");

export async function LoadPayment(
  account: string,
  id: string,
): Promise<PaymentRecord | undefined> {
  const record = await payments().get(id).run();
  return record?.account === account ? record : undefined;
}

export async function FindPaymentByPspReference(
  account: string,
  pspReference: string,
): Promise<PaymentRecord | undefined> {
  const found = await payments()
    .filter((record) =>
      record
        .key("pspReference")
        .eq(pspReference)
        .and(record.key("account").eq(account)),
    )
    .slice(0, 1)
    .run();
  return found[0];
}

export async function OpenPayment(
  draft: Omit<PaymentRecord, "revision">,
): Promise<PaymentRecord> {
  const record = { ...draft, revision: randomUUID() };
  try {
    await payments().insert(record).run();
    return record;
  } catch (error) {
    const existing = await payments().get(record._id).run();
    if (existing) return existing;
    throw error;
  }
}

export async function ChangePayment(
  record: PaymentRecord,
  change: (current: PaymentRecord) => PaymentChange | undefined,
): Promise<PaymentRecord> {
  let current = record;
  for (let conflicts = 0; conflicts < MAX_CONFLICTS; conflicts += 1) {
    const patch = change(current);
    if (!patch) return current;
    const nextRevision = randomUUID();
    const outcome = await payments()
      .atomicMutation(current._id, {
        type: "update",
        revisionField: "revision",
        expectedRevision: current.revision,
        nextRevision,
        patch,
      })
      .run();
    if (outcome === "applied") {
      return { ...current, ...patch, revision: nextRevision };
    }
    const latest = await payments().get(current._id).run();
    if (!latest) break;
    current = latest;
  }
  throw new PaymentError(
    `The record of payment ${record._id} could not be updated`,
    "record_conflict",
  );
}

export async function LoadCustomer(
  account: string,
  id: string,
): Promise<CustomerRecord | undefined> {
  const record = await customers().get(id).run();
  if (record?.account !== account || record.isDeleted) return undefined;
  return record;
}

export async function OpenCustomer(
  draft: Omit<CustomerRecord, "revision">,
): Promise<CustomerRecord> {
  const record = { ...draft, revision: randomUUID() };
  try {
    await customers().insert(record).run();
    return record;
  } catch (error) {
    const existing = await customers().get(record._id).run();
    if (existing) return existing;
    throw error;
  }
}

export async function EraseCustomer(record: CustomerRecord): Promise<void> {
  await customers()
    .get(record._id)
    .update({ email: null, name: null, metadata: null, isDeleted: true })
    .run();
}
