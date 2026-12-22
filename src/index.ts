import * as payment from "@antelopejs/interface-payment";
import { ImplementInterface } from "@antelopejs/interface-core";

import { type Config, ToAccount } from "./config";
import {
  ClearAccounts,
  DEFAULT_ACCOUNT,
  RegisterAccount,
} from "./implementations/payment/accounts";

export type { AccountConfig, Config, RecurringProcessingModel } from "./config";

export async function construct(config: Config): Promise<void> {
  RegisterAccount(ToAccount(DEFAULT_ACCOUNT, config, config));
  for (const [name, account] of Object.entries(config.accounts ?? {})) {
    RegisterAccount(ToAccount(name, account, config));
  }
  ImplementInterface(payment, await import("./implementations/payment"));
}

export function destroy(): void {
  ClearAccounts();
}
