import { createHash } from "node:crypto";

const ID_LENGTH = 32;
const TRAILING_ID = /[0-9a-f]{32}$/;
const REFERENCE_LIMIT = 80;
const SEPARATOR = "-";
const METHOD_SEPARATOR = ".";

export const CUSTOMER_PREFIX = "cus_";

export function HashId(...parts: string[]): string {
  return createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, ID_LENGTH);
}

/**
 * The merchant reference a payment carries at Adyen: the caller's own, then the
 * record's. Adyen documents the hyphen as the way to give one transaction
 * several references, and signs the whole value on every notification.
 */
export function PaymentReference(reference: string, record: string): string {
  const room = REFERENCE_LIMIT - SEPARATOR.length - ID_LENGTH;
  const own = Array.from(reference).slice(0, room).join("");
  return `${own}${SEPARATOR}${record}`;
}

export function ModificationReference(
  modification: string,
  record: string,
): string {
  return `${modification}${SEPARATOR}${record}`;
}

export function RecordOf(reference: string): string | undefined {
  return TRAILING_ID.exec(reference)?.[0];
}

export interface SavedMethod {
  customer: string;
  type: string;
  stored: string;
}

/**
 * Adyen reads and deletes a stored method only beside its shopper, and charges
 * it only under its own type, so the identifier carries all three.
 */
export function MethodId(method: SavedMethod): string {
  return [method.customer, method.type, method.stored].join(METHOD_SEPARATOR);
}

export function ParseMethodId(id: string): SavedMethod | undefined {
  const [customer, type, stored, ...rest] = id.split(METHOD_SEPARATOR);
  if (!customer?.startsWith(CUSTOMER_PREFIX)) return undefined;
  if (!type || !stored || rest.length > 0) return undefined;
  return { customer, type, stored };
}
