import {
  CustomerNotFoundError,
  PaymentError,
} from "@antelopejs/interface-payment";

import { AdyenApiError, AdyenTransportError } from "./http";

/**
 * Adyen's codes for a stored method, or its shopper, that does not exist:
 * https://docs.adyen.com/development-resources/error-codes.
 */
const MISSING_METHOD_CODES = new Set(["800", "803", "803_3"]);

const DEFINITIVE_STATUSES = new Set([400, 404, 422]);
const NOT_FOUND = 404;

export function IsDefinitiveRefusal(error: unknown): error is AdyenApiError {
  return (
    error instanceof AdyenApiError &&
    !error.isTransient &&
    DEFINITIVE_STATUSES.has(error.status)
  );
}

export function TranslateError<Cause>(cause: Cause): Cause | PaymentError {
  if (cause instanceof AdyenTransportError) {
    return new PaymentError(cause.message, "unreachable");
  }
  if (cause instanceof AdyenApiError) {
    return new PaymentError(
      cause.message,
      cause.errorCode ?? String(cause.status),
    );
  }
  return cause;
}

export async function Translating<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw TranslateError(error);
  }
}

export async function TranslatingMethod<T>(
  method: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const isMissing =
      error instanceof AdyenApiError &&
      (error.status === NOT_FOUND ||
        MISSING_METHOD_CODES.has(error.errorCode ?? ""));
    if (isMissing) {
      throw new CustomerNotFoundError(
        method,
        "payment method",
        error.errorCode,
      );
    }
    throw TranslateError(error);
  }
}
