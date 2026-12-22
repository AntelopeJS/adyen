export const MERCHANT_ACCOUNT = "StandInMerchant";
export const SECONDARY_MERCHANT_ACCOUNT = "StandInMerchantManual";
export const SECONDARY = "secondary";

export const HMAC_KEY = "11".repeat(32);
export const SECONDARY_HMAC_KEY = "22".repeat(32);
export const RETIRED_HMAC_KEY = "33".repeat(32);

const EXPIRY = {
  encryptedExpiryMonth: "test_03",
  encryptedExpiryYear: "test_2030",
  encryptedSecurityCode: "test_737",
};

/** A card as Drop-in would submit it, in the unencrypted form Adyen's test platform takes. */
function card(number: string, holderName = "John Smith") {
  return {
    type: "scheme",
    encryptedCardNumber: `test_${number}`,
    holderName,
    ...EXPIRY,
  };
}

export const CARDS = {
  approved: card("4111111111111111"),
  captureFails: card("4111111111111111", "capture failed"),
  declined: card("4111111111111111", "DECLINED"),
  enrolled: card("4917610000000000"),
  expired: card("4111111111111111", "CARD_EXPIRED"),
  refundFails: card("4111111111111111", "refund failed"),
  withoutBalance: card("4111111111111111", "NOT_ENOUGH_BALANCE"),
};

/** Drop-in's `state.data`, with the browser details 3D Secure needs. */
export function ComponentState(paymentMethod: ReturnType<typeof card>): string {
  return JSON.stringify({
    paymentMethod,
    origin: "https://merchant.invalid",
    browserInfo: {
      acceptHeader: "*/*",
      colorDepth: 24,
      javaEnabled: false,
      language: "en-US",
      screenHeight: 1080,
      screenWidth: 1920,
      timeZoneOffset: 0,
      userAgent: "suite",
    },
  });
}
