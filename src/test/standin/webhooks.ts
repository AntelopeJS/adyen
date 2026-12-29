import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import HmacValidator from "@adyen/api-library/lib/src/utils/hmacValidator";
import { NotificationRequestItem } from "@adyen/api-library/lib/src/typings/notification/notificationRequestItem";

import notifications from "./fixtures/notifications.json";
import type { JsonObject } from "../../implementations/payment/json";

export type EventCode = keyof typeof notifications | "PENDING";

export interface Endpoint {
  url: string;
  hmacKey: string;
}

export interface NotificationFacts {
  eventCode: EventCode;
  merchantAccountCode: string;
  merchantReference: string;
  pspReference: string;
  originalReference?: string;
  amount: { value: number; currency: string };
  isSuccess: boolean;
  reason?: string;
}

const ATTEMPTS = 20;
const RETRY_MS = 50;

function sign(facts: NotificationFacts, hmacKey: string): string {
  const eventCode = Object.values(NotificationRequestItem.EventCodeEnum).find(
    (code) => String(code) === facts.eventCode,
  );
  assert.ok(eventCode, `Adyen's library knows no ${facts.eventCode}`);
  const { True, False } = NotificationRequestItem.SuccessEnum;
  const { pspReference, originalReference, amount } = facts;
  const { merchantAccountCode, merchantReference } = facts;
  return new HmacValidator().calculateHmac(
    {
      amount,
      eventCode,
      eventDate: "",
      merchantAccountCode,
      merchantReference,
      originalReference,
      pspReference,
      success: facts.isSuccess ? True : False,
    },
    hmacKey,
  );
}

export function NotificationBody(
  facts: NotificationFacts,
  hmacKey: string,
): string {
  const { isSuccess, eventCode, reason = "", ...rest } = facts;
  const example: {
    additionalData?: JsonObject;
    paymentMethod?: string;
    operations?: string[];
  } = notifications[eventCode === "PENDING" ? "AUTHORISATION" : eventCode];
  const additionalData = {
    ...example.additionalData,
    hmacSignature: sign(facts, hmacKey),
  };
  const item = {
    ...example,
    ...rest,
    additionalData,
    eventCode,
    originalReference: facts.originalReference,
    eventDate: new Date().toISOString(),
    reason,
    success: String(isSuccess),
  };
  return JSON.stringify({
    live: "false",
    notificationItems: [{ NotificationRequestItem: item }],
  });
}

export class WebhookQueue {
  readonly delivered: { facts: NotificationFacts; body: string }[] = [];
  private readonly endpoints = new Map<string, Endpoint>();
  private queue: Promise<void> = Promise.resolve();
  private release: (() => void) | undefined;
  private gate: Promise<void> = Promise.resolve();
  private held: EventCode | undefined;

  register(merchantAccount: string, endpoint: Endpoint): void {
    this.endpoints.set(merchantAccount, endpoint);
  }

  /** Holds the queue from its next notice on, or from its next `eventCode`. */
  hold(eventCode?: EventCode): () => void {
    this.held = eventCode;
    this.gate = new Promise((resolve) => {
      this.release = resolve;
    });
    return () => this.release?.();
  }

  send(facts: NotificationFacts): void {
    this.queue = this.queue.then(async () => {
      if (!this.held || this.held === facts.eventCode) await this.gate;
      await this.deliver(facts);
    });
  }

  idle(): Promise<void> {
    return this.queue;
  }

  private async deliver(facts: NotificationFacts): Promise<void> {
    const endpoint = this.endpoints.get(facts.merchantAccountCode);
    if (!endpoint) return;
    const body = NotificationBody(facts, endpoint.hmacKey);
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const response = await fetch(endpoint.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }).catch(() => undefined);
      if (response?.ok) {
        this.delivered.push({ facts, body });
        return;
      }
      await delay(RETRY_MS);
    }
  }
}
