export interface LiveEnvironment {
  mode: "live";
  apiKey: string;
  merchantAccount: string;
  hmacKey: string;
  webhookPort: number;
}

export type TestEnvironment = LiveEnvironment | { mode: "stand-in" };

const VARIABLES = [
  "ADYEN_API_KEY",
  "ADYEN_MERCHANT_ACCOUNT",
  "ADYEN_HMAC_KEY",
  "ADYEN_WEBHOOK_PORT",
] as const;

export function ResolveEnvironment(
  env: Record<string, string | undefined>,
): TestEnvironment {
  const missing = VARIABLES.filter((name) => !env[name]);
  if (missing.length === VARIABLES.length) return { mode: "stand-in" };
  if (missing.length > 0) {
    throw new Error(
      `A run on an Adyen test account also needs ${missing.join(", ")}`,
    );
  }
  return {
    mode: "live",
    apiKey: env.ADYEN_API_KEY ?? "",
    merchantAccount: env.ADYEN_MERCHANT_ACCOUNT ?? "",
    hmacKey: env.ADYEN_HMAC_KEY ?? "",
    webhookPort: Number(env.ADYEN_WEBHOOK_PORT),
  };
}
