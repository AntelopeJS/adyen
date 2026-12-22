import { PaymentError } from "@antelopejs/interface-payment";

import { HashId } from "./ids";
import type { AdyenClient } from "./http";
import type { RecurringModel } from "./adyen-types";

export interface Account {
  name: string;
  client: AdyenClient;
  merchantAccount: string;
  webhookHmacKeys: string[];
  recurringProcessingModel: Exclude<RecurringModel, "CardOnFile">;
  checkoutCountryCode: string | undefined;
  checkoutThemeId: string | undefined;
  settleTimeoutMs: number;
}

export const DEFAULT_ACCOUNT = "";

/**
 * The identifier of what `idempotencyKey` creates on an account. Adyen checks
 * idempotency keys across a whole company account, so the merchant account is
 * part of it: two shops of one company may use the same key.
 * https://docs.adyen.com/development-resources/api-idempotency#key-scope-and-validity-time.
 */
export function NewId(
  { name, merchantAccount }: Account,
  kind: "checkout" | "customer" | "payment",
  idempotencyKey: string,
): string {
  return HashId(name, merchantAccount, kind, idempotencyKey);
}

const accounts = new Map<string, Account>();

export function RegisterAccount(account: Account): void {
  accounts.set(account.name, account);
}

export function ClearAccounts(): void {
  for (const { client } of accounts.values()) client.close();
  accounts.clear();
}

export function GetAccount(provider?: string): Account {
  const account = accounts.get(provider ?? DEFAULT_ACCOUNT);
  if (!account) {
    throw new PaymentError(
      provider
        ? `No Adyen account configured under "${provider}"`
        : "The Adyen module has no default account configured",
    );
  }
  return account;
}
