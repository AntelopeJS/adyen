import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type Amount,
  WebhookVerificationError,
} from "@antelopejs/interface-payment";

import { ParseJson } from "./json";
import { FromAdyenAmount } from "./currency";
import { type AdyenNotification, IsAdyenDelivery } from "./adyen-types";

export interface Notice {
  eventCode: string;
  isSuccess: boolean;
  amount: Amount;
  merchantAccount: string;
  merchantReference: string;
  originalReference: string;
  pspReference: string;
}

const HEX_KEY = /^(?:[0-9a-f]{2})+$/i;
const DELIMITER = ":";
const OUTCOMES = new Set(["true", "false"]);

function readItem(body: Uint8Array): AdyenNotification {
  const delivery = ParseJson(Buffer.from(body).toString("utf8"));
  if (!IsAdyenDelivery(delivery)) {
    throw new WebhookVerificationError(
      "The delivery is not a signed Standard webhook",
    );
  }
  const [item, ...others] = delivery.notificationItems;
  if (!item || others.length > 0) {
    throw new WebhookVerificationError(
      "The delivery does not carry exactly one notification, as every JSON webhook does",
    );
  }
  return item.NotificationRequestItem;
}

/**
 * The signed text joins its fields with colons. The merchant reference is the
 * caller's and may hold one, so the fields around it must not, or one signature
 * would vouch for several readings.
 */
function assertUnambiguous(item: AdyenNotification): void {
  const around = [
    item.pspReference,
    item.originalReference ?? "",
    item.merchantAccountCode,
    item.amount.currency,
    item.eventCode,
  ];
  const isPlain =
    around.every((field) => !field.includes(DELIMITER)) &&
    Number.isSafeInteger(item.amount.value) &&
    OUTCOMES.has(item.success);
  if (!isPlain) {
    throw new WebhookVerificationError("The notification is malformed");
  }
}

function signedText(item: AdyenNotification): string {
  return [
    item.pspReference,
    item.originalReference ?? "",
    item.merchantAccountCode,
    item.merchantReference ?? "",
    item.amount.value,
    item.amount.currency,
    item.eventCode,
    item.success,
  ].join(DELIMITER);
}

function isSignedWith(item: AdyenNotification, key: string): boolean {
  const expected = createHmac("sha256", Buffer.from(key, "hex"))
    .update(signedText(item), "utf8")
    .digest();
  const received = Buffer.from(item.additionalData.hmacSignature, "base64");
  return (
    expected.length === received.length && timingSafeEqual(expected, received)
  );
}

/**
 * Establishes a delivery as Adyen's and returns what its signature covers. The
 * event's date, its reason and everything under `additionalData` are not
 * covered, so they are left behind here:
 * https://docs.adyen.com/development-resources/webhooks/secure-webhooks/verify-hmac-signatures.
 *
 * @param hmacKeys - The webhook's key, and any it is being rotated from
 * @throws WebhookVerificationError if no key signed the delivery
 */
export function ReadNotice(body: Uint8Array, hmacKeys: string[]): Notice {
  if (hmacKeys.length === 0 || !hmacKeys.every((key) => HEX_KEY.test(key))) {
    throw new WebhookVerificationError(
      "webhookHmacKey is missing or is not the hexadecimal key from the Customer Area, so no delivery can be verified",
    );
  }
  const item = readItem(body);
  assertUnambiguous(item);
  if (!hmacKeys.some((key) => isSignedWith(item, key))) {
    throw new WebhookVerificationError(
      "The notification's HMAC signature does not match",
    );
  }
  return {
    eventCode: item.eventCode,
    isSuccess: item.success === "true",
    amount: FromAdyenAmount(item.amount),
    merchantAccount: item.merchantAccountCode,
    merchantReference: item.merchantReference ?? "",
    originalReference: item.originalReference ?? "",
    pspReference: item.pspReference,
  };
}
