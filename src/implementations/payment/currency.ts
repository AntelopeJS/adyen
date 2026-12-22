import { type Amount, PaymentError } from "@antelopejs/interface-payment";

const HUNDRED = 100;

/**
 * Currencies whose decimals at Adyen differ from ISO 4217, which the contract
 * follows: https://docs.adyen.com/development-resources/currency-codes#note.
 */
const FINER_AT_ADYEN = new Set(["CLP", "ISK"]);
const COARSER_AT_ADYEN = new Set(["CVE", "IDR"]);

export function ToAdyenAmount(amount: Amount): Amount {
  const currency = amount.currency.toUpperCase();
  if (!Number.isSafeInteger(amount.value) || amount.value < 0) {
    throw new PaymentError(
      `An amount is a whole, non-negative number of minor units, not ${amount.value}`,
      "invalid_amount",
    );
  }
  if (FINER_AT_ADYEN.has(currency)) {
    return { value: amount.value * HUNDRED, currency };
  }
  if (!COARSER_AT_ADYEN.has(currency)) return { value: amount.value, currency };
  if (amount.value % HUNDRED !== 0) {
    throw new PaymentError(
      `Adyen takes ${currency} in whole units, and ${amount.value} minor units is not one`,
      "invalid_amount",
    );
  }
  return { value: amount.value / HUNDRED, currency };
}

export function FromAdyenAmount(amount: Amount): Amount {
  const { currency, value } = amount;
  if (FINER_AT_ADYEN.has(currency)) return { value: value / HUNDRED, currency };
  if (COARSER_AT_ADYEN.has(currency)) {
    return { value: value * HUNDRED, currency };
  }
  return { value, currency };
}
