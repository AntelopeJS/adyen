import {
  type Customer,
  CustomerNotFoundError,
  type CustomerRequest,
  type PaymentMethod,
  type PaymentMethodType,
} from "@antelopejs/interface-payment";

import { RequireCustomer } from "./creation";
import { type Account, GetAccount, NewId } from "./accounts";
import { Translating, TranslatingMethod } from "./errors";
import { MethodId, ParseMethodId } from "./ids";
import {
  type CustomerRecord,
  EraseCustomer,
  LoadCustomer,
  OpenCustomer,
} from "./records";
import {
  type AdyenStoredMethod,
  type AdyenStoredMethods,
  IsAdyenStoredMethods,
} from "./adyen-types";

const CARD = "scheme";
const CENTURY = 2000;
const CUSTOMER_PREFIX = "cus_";
const STORED_METHODS = "/storedPaymentMethods";

/** https://docs.adyen.com/payment-methods/payment-method-types. */
const CATEGORY_BY_TYPE = new Map<string, PaymentMethodType>([
  ["ach", "bank_account"],
  ["applepay", "wallet"],
  ["directdebit_GB", "bank_account"],
  ["googlepay", "wallet"],
  ["paypal", "wallet"],
  ["scheme", "card"],
  ["sepadirectdebit", "bank_account"],
]);

function toCustomer(record: CustomerRecord): Customer {
  const customer: Customer = { id: record._id };
  if (record.email) customer.email = record.email;
  if (record.name) customer.name = record.name;
  if (record.metadata) customer.metadata = record.metadata;
  return customer;
}

/**
 * Adyen has no customer, only a `shopperReference` of the merchant's choosing.
 * The record here is what makes one exist, be found again and be deleted.
 */
export async function CreateCustomer(
  request: CustomerRequest,
  idempotencyKey: string,
  provider?: string,
): Promise<Customer> {
  const account = GetAccount(provider);
  const record = await OpenCustomer({
    _id: `${CUSTOMER_PREFIX}${NewId(account, "customer", idempotencyKey)}`,
    account: account.name,
    email: request.email ?? null,
    name: request.name ?? null,
    metadata: request.metadata ?? null,
    isDeleted: false,
  });
  return toCustomer(record);
}

export async function GetCustomer(
  id: string,
  provider?: string,
): Promise<Customer> {
  return toCustomer(await RequireCustomer(GetAccount(provider), id));
}

function shopperQuery(account: Account, customer: string): string {
  return new URLSearchParams({
    merchantAccount: account.merchantAccount,
    shopperReference: customer,
  }).toString();
}

async function storedMethods(
  account: Account,
  customer: string,
): Promise<AdyenStoredMethod[]> {
  const { storedPaymentMethods } = await Translating<AdyenStoredMethods>(() =>
    account.client.send(
      {
        method: "GET",
        path: `${STORED_METHODS}?${shopperQuery(account, customer)}`,
      },
      IsAdyenStoredMethods,
    ),
  );
  return storedPaymentMethods ?? [];
}

function toPaymentMethod(
  stored: AdyenStoredMethod,
  customer: string,
): PaymentMethod {
  const type = stored.type ?? CARD;
  const method: PaymentMethod = {
    id: MethodId({ customer, type, stored: stored.id }),
    type: CATEGORY_BY_TYPE.get(type) ?? "other",
    customer,
    createdAt: Date.parse(stored.createdAt ?? "") || 0,
  };
  if (method.type === "card") {
    method.card = {
      brand: stored.brand ?? "",
      last4: stored.lastFour ?? "",
      expiryMonth: Number(stored.expiryMonth),
      expiryYear: CENTURY + (Number(stored.expiryYear) % 100),
    };
  }
  return method;
}

export async function ListPaymentMethods(
  customer: string,
  provider?: string,
): Promise<PaymentMethod[]> {
  const account = GetAccount(provider);
  await RequireCustomer(account, customer);
  const stored = await storedMethods(account, customer);
  return stored
    .map((each) => toPaymentMethod(each, customer))
    .sort((first, second) => second.createdAt - first.createdAt);
}

async function deleteStored(
  account: Account,
  customer: string,
  stored: string,
): Promise<void> {
  await account.client.execute({
    method: "DELETE",
    path: `${STORED_METHODS}/${encodeURIComponent(stored)}?${shopperQuery(account, customer)}`,
  });
}

export async function DetachPaymentMethod(
  id: string,
  _idempotencyKey: string,
  provider?: string,
): Promise<void> {
  const account = GetAccount(provider);
  const method = ParseMethodId(id);
  const owner = method && (await LoadCustomer(account.name, method.customer));
  if (!method || !owner) throw new CustomerNotFoundError(id, "payment method");
  await TranslatingMethod(id, () =>
    deleteStored(account, owner._id, method.stored),
  );
}

export async function DeleteCustomer(
  id: string,
  _idempotencyKey: string,
  provider?: string,
): Promise<void> {
  const account = GetAccount(provider);
  const customer = await RequireCustomer(account, id);
  const methods = await storedMethods(account, id);
  await Translating(() =>
    Promise.all(methods.map((each) => deleteStored(account, id, each.id))),
  );
  await EraseCustomer(customer);
}
