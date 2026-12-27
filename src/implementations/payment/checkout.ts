import {
  type CheckoutSession,
  type CheckoutSessionRequest,
  PaymentError,
  type PaymentLocale,
  PaymentNotFoundError,
} from "@antelopejs/interface-payment";

import { Translating } from "./errors";
import { Authorisation, StatusOf } from "./ledger";
import { type Account, GetAccount } from "./accounts";
import { type AdyenHostedPage, IsAdyenSession } from "./adyen-types";
import { LoadPayment, type PaymentRecord } from "./records";
import {
  CommonFields,
  CreateOnce,
  DraftOf,
  FindAnswered,
  RequireCustomer,
} from "./creation";

/** Languages whose likeliest region is not the one the contract means, or that Adyen names otherwise. */
const LOCALE_EXCEPTIONS: Partial<Record<PaymentLocale, string>> = {
  "es-419": "es-MX",
  nb: "no-NO",
  pt: "pt-PT",
};

/**
 * Adyen takes a two-letter language with a country, so a language alone is
 * given its likeliest one.
 */
function shopperLocale(locale: PaymentLocale | undefined): string | undefined {
  if (!locale || locale === "auto") return undefined;
  const known = LOCALE_EXCEPTIONS[locale];
  if (known) return known;
  const { language, region } = new Intl.Locale(locale).maximize();
  return language.length === 2 ? `${language}-${region}` : undefined;
}

function hostedFields(
  account: Account,
  request: CheckoutSessionRequest,
): AdyenHostedPage {
  const locale = shopperLocale(request.locale);
  return {
    mode: "hosted",
    returnUrl: request.successUrl,
    shopperInteraction: "Ecommerce",
    ...(account.checkoutCountryCode && {
      countryCode: account.checkoutCountryCode,
    }),
    ...(account.checkoutThemeId && { themeId: account.checkoutThemeId }),
    ...(locale && { shopperLocale: locale }),
    ...(request.savePaymentMethod && {
      storePaymentMethodMode: "enabled",
      recurringProcessingModel: account.recurringProcessingModel,
    }),
  };
}

function toSession(record: PaymentRecord): CheckoutSession {
  const session: CheckoutSession = {
    id: record._id,
    redirectUrl: record.redirectUrl ?? "",
    status: StatusOf(record),
  };
  const isAnswered = record.pspReference && record.authorisation !== "open";
  if (isAnswered || record.isSplit) session.payment = record._id;
  if (record.expiresAt) session.expiresAt = record.expiresAt;
  return session;
}

export async function CreateCheckoutSession(
  request: CheckoutSessionRequest,
  idempotencyKey: string,
  provider?: string,
): Promise<CheckoutSession> {
  if (request.savePaymentMethod && !request.customer) {
    throw new PaymentError("savePaymentMethod requires a customer");
  }
  const account = GetAccount(provider);
  const draft = DraftOf(account, request, idempotencyKey, true);
  const opened = await FindAnswered(draft);
  if (opened) return toSession(opened);
  const customer = request.customer
    ? await RequireCustomer(account, request.customer)
    : undefined;
  const body = {
    ...CommonFields(account, draft, customer),
    ...hostedFields(account, request),
  };
  const record = await CreateOnce(draft, async ({ _id }) => {
    const page = await Translating(() =>
      account.client.send(
        { method: "POST", path: "/sessions", body, idempotencyKey: _id },
        IsAdyenSession,
      ),
    );
    return (current) =>
      Authorisation(current, "open", {
        redirectUrl: page.url,
        expiresAt: Date.parse(page.expiresAt),
      });
  });
  return toSession(record);
}

/**
 * Adyen reads a session back only with the `sessionResult` it hands the payer's
 * browser, so the answer here is what its webhooks have said.
 */
export async function GetCheckoutSession(
  id: string,
  provider?: string,
): Promise<CheckoutSession> {
  const record = await LoadPayment(GetAccount(provider).name, id);
  if (!record?.isHosted) {
    throw new PaymentNotFoundError(id, "checkout session");
  }
  return toSession(record);
}
