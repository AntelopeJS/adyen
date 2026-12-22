import { setTimeout as delay } from "node:timers/promises";
import { type IncomingMessage, Agent as HttpAgent, request } from "node:http";
import { Agent as HttpsAgent, request as secureRequest } from "node:https";

import { ParseJson } from "./json";
import { type Guard, IsText, ObjectWith, Optional } from "./guards";

type HttpMethod = "DELETE" | "GET" | "POST";

export interface AdyenRequest {
  method: HttpMethod;
  path: string;
  body?: unknown;
  idempotencyKey?: string;
}

export interface ClientSettings {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
}

type AdyenHeaders = {
  accept: string;
  "x-api-key": string;
  "content-type"?: string;
  "content-length"?: number;
  "idempotency-key"?: string;
};

interface Answer {
  status: number;
  isTransient: boolean;
  text: string;
}

const SECURE_PROTOCOL = "https:";
const TRANSIENT_HEADER = "transient-error";
const RETRY_DELAYS_MS = [200, 1000];
const FIRST_FAILURE = 400;

/**
 * Adyen closes a connection after 60 idle seconds and asks for a client limit
 * between 30 and 50, with TCP keepalive on:
 * https://docs.adyen.com/development-resources/live-endpoints#connection-keepalive.
 */
const IDLE_SOCKET_MS = 45_000;
const TCP_KEEPALIVE_MS = 10_000;

export class AdyenApiError extends Error {
  constructor(
    readonly status: number,
    /** Adyen's `transient-error` header: nothing happened, and a retry may work. */
    readonly isTransient: boolean,
    readonly errorCode: string | undefined,
    detail: string | undefined,
  ) {
    super(
      `Adyen answered ${status}${errorCode ? ` ${errorCode}` : ""}${detail ? `: ${detail}` : ""}`,
    );
    this.name = "AdyenApiError";
  }
}

export class AdyenTransportError extends Error {
  constructor(reason: string) {
    super(`Adyen could not be reached: ${reason}`);
    this.name = "AdyenTransportError";
  }
}

const IsErrorBody = ObjectWith<{ errorCode?: string; message?: string }>({
  errorCode: Optional(IsText),
  message: Optional(IsText),
});

function toApiError({ status, isTransient, text }: Answer): AdyenApiError {
  const body = ParseJson(text);
  const said = IsErrorBody(body) ? body : {};
  return new AdyenApiError(status, isTransient, said.errorCode, said.message);
}

async function readAnswer(response: IncomingMessage): Promise<Answer> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk);
  }
  return {
    status: response.statusCode ?? 0,
    isTransient: response.headers[TRANSIENT_HEADER] === "true",
    text: Buffer.concat(chunks).toString("utf8"),
  };
}

export class AdyenClient {
  private readonly agent: HttpAgent | HttpsAgent;
  private readonly isSecure: boolean;

  constructor(private readonly settings: ClientSettings) {
    this.isSecure = new URL(settings.baseUrl).protocol === SECURE_PROTOCOL;
    const options = {
      keepAlive: true,
      keepAliveMsecs: TCP_KEEPALIVE_MS,
      timeout: IDLE_SOCKET_MS,
    };
    this.agent = this.isSecure
      ? new HttpsAgent(options)
      : new HttpAgent(options);
  }

  close(): void {
    this.agent.destroy();
  }

  async send<T>(sent: AdyenRequest, isAnswer: Guard<T>): Promise<T> {
    const { status, text } = await this.exchange(sent);
    const body = ParseJson(text);
    if (!isAnswer(body)) {
      throw new AdyenApiError(status, false, "unexpected_response", undefined);
    }
    return body;
  }

  async execute(sent: AdyenRequest): Promise<void> {
    await this.exchange(sent);
  }

  /**
   * One deadline covers every attempt, so a call never outlives `timeoutMs`.
   * Adyen asks for a retry only of an answer it marks transient. A request that
   * got no answer is retried too: a POST repeats its idempotency key and a GET
   * changes nothing, while a repeated DELETE would report its own success as a
   * missing record.
   */
  private async exchange(sent: AdyenRequest): Promise<Answer> {
    const deadline = Date.now() + this.settings.timeoutMs;
    const signal = AbortSignal.timeout(this.settings.timeoutMs);
    for (const pause of RETRY_DELAYS_MS) {
      try {
        return await this.attempt(sent, signal);
      } catch (error) {
        const isLate = Date.now() + pause >= deadline;
        const isRepeatable =
          error instanceof AdyenApiError
            ? error.isTransient
            : sent.method !== "DELETE";
        if (isLate || !isRepeatable) throw error;
      }
      await delay(pause);
    }
    return this.attempt(sent, signal);
  }

  private async attempt(
    sent: AdyenRequest,
    signal: AbortSignal,
  ): Promise<Answer> {
    const answer = await this.transmit(sent, signal).catch((cause: unknown) => {
      if (signal.aborted) {
        throw new AdyenTransportError(
          `no answer within ${this.settings.timeoutMs} ms`,
        );
      }
      throw new AdyenTransportError(
        cause instanceof Error ? cause.message : String(cause),
      );
    });
    if (answer.status >= FIRST_FAILURE) throw toApiError(answer);
    return answer;
  }

  private transmit(sent: AdyenRequest, signal: AbortSignal): Promise<Answer> {
    const body =
      sent.body === undefined ? undefined : JSON.stringify(sent.body);
    return new Promise((resolve, reject) => {
      const open = this.isSecure ? secureRequest : request;
      const outgoing = open(
        `${this.settings.baseUrl}${sent.path}`,
        {
          method: sent.method,
          headers: this.headers(sent, body),
          agent: this.agent,
          signal,
        },
        (response) => {
          readAnswer(response).then(resolve, reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  }

  private headers(sent: AdyenRequest, body: string | undefined): AdyenHeaders {
    const headers: AdyenHeaders = {
      accept: "application/json",
      "x-api-key": this.settings.apiKey,
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(body);
    }
    if (sent.idempotencyKey) headers["idempotency-key"] = sent.idempotencyKey;
    return headers;
  }
}
