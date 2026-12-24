import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from "node:http";

import answers from "./fixtures/answers.json";
import {
  IsJsonObject,
  type JsonObject,
  type JsonValue,
  ParseJson,
} from "../../implementations/payment/json";

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: JsonObject;
  idempotencyKey: string | undefined;
}

export interface Reply {
  status: number;
  body?: JsonValue;
  isTransient?: boolean;
}

export interface RecordedCall extends Omit<Call, "query"> {
  status: number;
  isReplay: boolean;
}

export type Fault =
  | { kind: "reply"; reply: Reply }
  | { kind: "drop" }
  | { kind: "hang" }
  | { kind: "trickle" }
  | { kind: "answer-lost" };

export type Handler = (call: Call) => Reply | undefined;

const IDLE_TIMEOUT_MS = 60_000;
const TRICKLE_MS = 100;
const NOT_FOUND = 404;
const UNAUTHORIZED = 401;
const UNPROCESSABLE = 422;
const KEY_LIMIT = 64;

export function IsAddress(
  address: ReturnType<Server["address"]>,
): address is AddressInfo {
  return typeof address === "object" && address !== null;
}

async function readBody(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk);
  }
  const body = ParseJson(Buffer.concat(chunks).toString("utf8"));
  return IsJsonObject(body) ? body : {};
}

function trickle(response: ServerResponse): void {
  const timer = setInterval(() => response.write(" "), TRICKLE_MS);
  response.on("close", () => clearInterval(timer));
}

function inProgress(): Reply {
  return {
    status: UNPROCESSABLE,
    isTransient: true,
    body: {
      ...answers.unprocessable,
      errorCode: "704",
      message: "request already processed or in progress",
    },
  };
}

export class StandInServer {
  readonly calls: RecordedCall[] = [];
  connections = 0;
  latencyMs = 0;
  private readonly faults: Fault[] = [];
  private readonly replies = new Map<string, Reply>();
  private readonly inFlight = new Set<string>();
  private readonly server: Server;

  constructor(
    private readonly apiKey: string,
    private readonly handle: Handler,
    private readonly openPage: (
      path: string,
      query: URLSearchParams,
    ) => boolean,
  ) {
    this.server = createServer((request, response) => {
      void this.dispatch(request, response);
    });
    this.server.keepAliveTimeout = IDLE_TIMEOUT_MS;
    this.server.on("connection", () => {
      this.connections += 1;
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server.address();
    if (!IsAddress(address)) {
      throw new Error("The stand-in is not listening on a TCP port");
    }
    return `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  injectFault(fault: Fault, times = 1): void {
    for (let count = 0; count < times; count += 1) this.faults.push(fault);
  }

  clearFaults(): void {
    this.faults.length = 0;
  }

  private async dispatch(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", "http://stand-in");
    if (this.openPage(url.pathname, url.searchParams)) {
      response.end("The payer is done here");
      return;
    }
    const fault = this.faults.shift();
    if (fault?.kind === "drop") {
      request.socket.destroy();
      return;
    }
    if (fault?.kind === "hang") return;
    if (fault?.kind === "trickle") {
      trickle(response);
      return;
    }
    const reply =
      fault?.kind === "reply" ? fault.reply : await this.answer(request, url);
    if (this.latencyMs > 0) await delay(this.latencyMs);
    if (fault?.kind === "answer-lost") {
      request.socket.destroy();
      return;
    }
    this.write(response, reply);
  }

  private write(response: ServerResponse, reply: Reply): void {
    response.statusCode = reply.status;
    response.setHeader("connection", "keep-alive");
    if (reply.isTransient) response.setHeader("transient-error", "true");
    if (reply.body === undefined) {
      response.end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(reply.body));
  }

  private async answer(request: IncomingMessage, url: URL): Promise<Reply> {
    const header = request.headers["idempotency-key"];
    const call: Call = {
      method: request.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      body: await readBody(request),
      idempotencyKey: Array.isArray(header) ? header[0] : header,
    };
    if (request.headers["x-api-key"] !== this.apiKey) {
      const body = answers.unauthorized;
      return this.record(call, { status: UNAUTHORIZED, body }, false);
    }
    return this.idempotent(call);
  }

  private idempotent(call: Call): Reply {
    const key = call.idempotencyKey;
    if (call.method !== "POST" || !key) {
      return this.record(call, this.reply(call), false);
    }
    if (key.length > KEY_LIMIT) {
      const body = {
        ...answers.badRequest,
        message: "Idempotency key too long",
      };
      return this.record(call, { status: 400, body }, false);
    }
    const known = this.replies.get(key);
    if (known) return this.record(call, known, true);
    if (this.inFlight.has(key)) return this.record(call, inProgress(), true);
    const reply = this.reply(call);
    this.remember(key, reply);
    return this.record(call, reply, false);
  }

  private remember(key: string, reply: Reply): void {
    if (this.latencyMs === 0) {
      this.replies.set(key, reply);
      return;
    }
    this.inFlight.add(key);
    setTimeout(() => {
      this.inFlight.delete(key);
      this.replies.set(key, reply);
    }, this.latencyMs).unref();
  }

  private reply(call: Call): Reply {
    return this.handle(call) ?? { status: NOT_FOUND };
  }

  private record(call: Call, reply: Reply, isReplay: boolean): Reply {
    const { method, path, body, idempotencyKey } = call;
    const { status } = reply;
    this.calls.push({ method, path, body, idempotencyKey, status, isReplay });
    return reply;
  }
}
