import { MongoMemoryServer } from "mongodb-memory-server-core";
import {
  type AntelopeConfig,
  defineConfig,
} from "@antelopejs/interface-core/config";

import type { Config } from "../config";
import { type LiveEnvironment, ResolveEnvironment } from "./environment";
import { RegisterStandIn, STAND_IN_API_KEY, StandIn } from "./standin";
import {
  CARDS,
  ComponentState,
  HMAC_KEY,
  MERCHANT_ACCOUNT,
  RETIRED_HMAC_KEY,
  SECONDARY,
  SECONDARY_HMAC_KEY,
  SECONDARY_MERCHANT_ACCOUNT,
} from "./constants";

const MONGO_VERSION = "8.0.8";
const TEST_POLL_MS = 100;
const LIVE_SETTLE_MS = 45_000;

let standIn: StandIn | undefined;
let mongod: MongoMemoryServer | undefined;

function liveConfig(environment: LiveEnvironment): Config {
  const { apiKey, merchantAccount, hmacKey } = environment;
  return {
    apiKey,
    merchantAccount,
    webhookHmacKey: hmacKey,
    settleTimeoutMs: LIVE_SETTLE_MS,
  };
}

async function standInConfig(): Promise<Config> {
  standIn = new StandIn({
    [MERCHANT_ACCOUNT]: "immediate",
    [SECONDARY_MERCHANT_ACCOUNT]: "manual",
  });
  const baseUrl = await standIn.start();
  RegisterStandIn(standIn);
  return {
    apiKey: STAND_IN_API_KEY,
    baseUrl,
    merchantAccount: MERCHANT_ACCOUNT,
    webhookHmacKey: HMAC_KEY,
    timeoutMs: 1500,
    settleTimeoutMs: 1500,
    accounts: {
      [SECONDARY]: {
        apiKey: STAND_IN_API_KEY,
        baseUrl,
        merchantAccount: SECONDARY_MERCHANT_ACCOUNT,
        webhookHmacKey: [SECONDARY_HMAC_KEY, RETIRED_HMAC_KEY],
        recurringProcessingModel: "UnscheduledCardOnFile",
        checkoutCountryCode: "NL",
        checkoutThemeId: "suite-theme",
      },
    },
  };
}

function otherModules(
  mongoUrl: string,
): NonNullable<AntelopeConfig["modules"]> {
  return {
    mongodb: {
      source: { type: "local", path: "node_modules/@antelopejs/mongodb" },
      config: { url: mongoUrl, database: "adyen_test" },
    },
    subscriptions: {
      source: {
        type: "local",
        path: "node_modules/@antelopejs/payment-subscriptions",
      },
      config: { pollIntervalMs: TEST_POLL_MS, sweepIntervalMs: TEST_POLL_MS },
    },
    probe: { source: { type: "local", path: "test/renewal-probe" } },
  };
}

export default defineConfig({
  name: "adyen-test",
  cacheFolder: ".antelope/cache",
  modules: {
    local: { source: { type: "local", path: "." } },
  },
  test: {
    folder: "dist/test",
    async setup() {
      const environment = ResolveEnvironment(process.env);
      const config =
        environment.mode === "live"
          ? liveConfig(environment)
          : await standInConfig();
      Object.assign(process.env, {
        ANTELOPE_PAYMENT_TEST_CURRENCY: "EUR",
        ANTELOPE_PAYMENT_TEST_METHOD: ComponentState(CARDS.approved),
        ANTELOPE_PAYMENT_TEST_METHOD_DECLINED: ComponentState(CARDS.declined),
      });
      mongod = await MongoMemoryServer.create({
        binary: { version: MONGO_VERSION },
      });
      return {
        modules: { local: { config }, ...otherModules(mongod.getUri()) },
      };
    },
    async cleanup() {
      await standIn?.stop();
      await mongod?.stop();
    },
  },
});
