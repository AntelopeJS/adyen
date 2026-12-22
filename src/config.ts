import { AdyenClient } from "./implementations/payment/http";
import type { Account } from "./implementations/payment/accounts";

/** How a saved method's later off-session charges are declared to the schemes. */
export type RecurringProcessingModel = "Subscription" | "UnscheduledCardOnFile";

export interface AccountConfig {
  /** The API key of a web service credential, sent as `x-api-key`. */
  apiKey: string;
  /** The merchant account every payment is made on. */
  merchantAccount: string;
  /**
   * The live URL prefix from the live Customer Area (_Developers_ › _API URLs_
   * › _Prefix_), such as `1797a841fbb37ca7-AdyenDemo`. Setting it is what makes
   * an account live; without it every call goes to Adyen's test environment.
   */
  liveUrlPrefix?: string;
  /** Replaces the URL of the Checkout API, version included. For a stand-in or a proxy. */
  baseUrl?: string;
  /**
   * The HMAC key of the account's Standard webhook, in hexadecimal. While a key
   * is being rotated, give both: Adyen signs with the old one for some time.
   */
  webhookHmacKey?: string | string[];
  /**
   * How a saved method's off-session charges are declared: `Subscription` for a
   * fixed schedule, `UnscheduledCardOnFile` for charges at varying times.
   * Default `Subscription`.
   */
  recurringProcessingModel?: RecurringProcessingModel;
  /** The country sent with every hosted page, which decides the payment methods it offers. */
  checkoutCountryCode?: string;
  /** The theme of the hosted page, from the Customer Area. */
  checkoutThemeId?: string;
}

export interface Config extends AccountConfig {
  /**
   * Additional Adyen accounts, keyed by the name callers pass as the payment
   * interface's trailing `provider` selector. The top-level fields are the
   * default account, used when no selector is given.
   */
  accounts?: Record<string, AccountConfig>;
  /** How long one call to Adyen may take, its retries included. Default 30 seconds. */
  timeoutMs?: number;
  /**
   * How long a capture or a cancel waits for the webhook that settles it before
   * returning the payment as `pending`. Default 10 seconds.
   */
  settleTimeoutMs?: number;
}

const API_VERSION = "v72";
const TEST_BASE_URL = `https://checkout-test.adyen.com/${API_VERSION}`;
const LIVE_URL_PREFIX = /^[a-z0-9-]+$/i;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 10_000;

export function BaseUrl(account: AccountConfig): string {
  if (account.baseUrl) return account.baseUrl.replace(/\/+$/, "");
  const prefix = account.liveUrlPrefix;
  if (!prefix) return TEST_BASE_URL;
  if (!LIVE_URL_PREFIX.test(prefix)) {
    throw new Error(
      `liveUrlPrefix is the prefix alone, such as 1797a841fbb37ca7-AdyenDemo, not "${prefix}"`,
    );
  }
  return `https://${prefix}-checkout-live.adyenpayments.com/checkout/${API_VERSION}`;
}

export function ToAccount(
  name: string,
  account: AccountConfig,
  config: Config,
): Account {
  return {
    name,
    client: new AdyenClient({
      baseUrl: BaseUrl(account),
      apiKey: account.apiKey,
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    }),
    merchantAccount: account.merchantAccount,
    webhookHmacKeys: [account.webhookHmacKey ?? []].flat(),
    recurringProcessingModel:
      account.recurringProcessingModel ?? "Subscription",
    checkoutCountryCode: account.checkoutCountryCode,
    checkoutThemeId: account.checkoutThemeId,
    settleTimeoutMs: config.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS,
  };
}
