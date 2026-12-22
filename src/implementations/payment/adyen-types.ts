import { IsCount, IsText, ListOf, ObjectWith, Optional } from "./guards";
import type { JsonObject, JsonValue } from "./json";

interface AdyenAmount {
  value: number;
  currency: string;
}

export type RecurringModel =
  | "CardOnFile"
  | "Subscription"
  | "UnscheduledCardOnFile";

export interface AdyenCreation {
  merchantAccount: string;
  amount: AdyenAmount;
  reference: string;
  captureDelayHours?: number;
  additionalData?: { manualCapture: "true" };
  shopperReference?: string;
  shopperEmail?: string;
}

export interface AdyenInteraction {
  shopperInteraction: "ContAuth" | "Ecommerce";
  recurringProcessingModel?: RecurringModel;
  storePaymentMethod?: boolean;
  authenticationData?: {
    attemptAuthentication?: "always";
    threeDSRequestData: { nativeThreeDS: "disabled" };
  };
}

export interface AdyenPayerInput {
  paymentMethod: JsonObject;
  billingAddress?: JsonValue;
  browserInfo?: JsonValue;
  origin?: JsonValue;
  riskData?: JsonValue;
}

export interface AdyenPaymentRequest
  extends AdyenCreation, AdyenInteraction, AdyenPayerInput {
  returnUrl: string;
  redirectToIssuerMethod: "GET";
}

export interface AdyenHostedPage {
  mode: "hosted";
  returnUrl: string;
  shopperInteraction: "Ecommerce";
  countryCode?: string;
  themeId?: string;
  shopperLocale?: string;
  storePaymentMethodMode?: "enabled";
  recurringProcessingModel?: RecurringModel;
}

export interface AdyenModificationFields {
  amount?: AdyenAmount;
  merchantRefundReason?: string;
}

interface AdyenAction {
  type?: string;
  url?: string;
}

export interface AdyenPayment {
  resultCode: string;
  pspReference?: string;
  refusalReason?: string;
  refusalReasonCode?: string;
  action?: AdyenAction;
  additionalData?: { "tokenization.storedPaymentMethodId"?: string };
}

export interface AdyenSession {
  id: string;
  url: string;
  expiresAt: string;
}

export interface AdyenModification {
  pspReference: string;
  status: string;
}

export interface AdyenStoredMethod {
  id: string;
  type?: string;
  brand?: string;
  lastFour?: string;
  expiryMonth?: string;
  expiryYear?: string;
  createdAt?: string;
}

export interface AdyenStoredMethods {
  storedPaymentMethods?: AdyenStoredMethod[];
}

export interface AdyenNotification {
  additionalData: { hmacSignature: string };
  amount: AdyenAmount;
  eventCode: string;
  merchantAccountCode: string;
  merchantReference?: string;
  originalReference?: string;
  pspReference: string;
  success: string;
}

export interface AdyenDelivery {
  notificationItems: { NotificationRequestItem: AdyenNotification }[];
}

const IsAdyenAmount = ObjectWith<AdyenAmount>({
  value: IsCount,
  currency: IsText,
});

export const IsAdyenPayment = ObjectWith<AdyenPayment>({
  resultCode: IsText,
  pspReference: Optional(IsText),
  refusalReason: Optional(IsText),
  refusalReasonCode: Optional(IsText),
  action: Optional(
    ObjectWith<AdyenAction>({ type: Optional(IsText), url: Optional(IsText) }),
  ),
  additionalData: Optional(
    ObjectWith<NonNullable<AdyenPayment["additionalData"]>>({
      "tokenization.storedPaymentMethodId": Optional(IsText),
    }),
  ),
});

export const IsAdyenSession = ObjectWith<AdyenSession>({
  id: IsText,
  url: IsText,
  expiresAt: IsText,
});

export const IsAdyenModification = ObjectWith<AdyenModification>({
  pspReference: IsText,
  status: IsText,
});

export const IsAdyenStoredMethods = ObjectWith<AdyenStoredMethods>({
  storedPaymentMethods: Optional(
    ListOf(
      ObjectWith<AdyenStoredMethod>({
        id: IsText,
        type: Optional(IsText),
        brand: Optional(IsText),
        lastFour: Optional(IsText),
        expiryMonth: Optional(IsText),
        expiryYear: Optional(IsText),
        createdAt: Optional(IsText),
      }),
    ),
  ),
});

export const IsAdyenDelivery = ObjectWith<AdyenDelivery>({
  notificationItems: ListOf(
    ObjectWith<AdyenDelivery["notificationItems"][number]>({
      NotificationRequestItem: ObjectWith<AdyenNotification>({
        additionalData: ObjectWith<AdyenNotification["additionalData"]>({
          hmacSignature: IsText,
        }),
        amount: IsAdyenAmount,
        eventCode: IsText,
        merchantAccountCode: IsText,
        merchantReference: Optional(IsText),
        originalReference: Optional(IsText),
        pspReference: IsText,
        success: IsText,
      }),
    }),
  ),
});
