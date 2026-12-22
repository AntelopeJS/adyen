import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  type ChildProcess,
  type Serializable,
  execFileSync,
  fork,
} from "node:child_process";

import { ClientsFor, type Pay } from "./clients";
import { type Served, Serve } from "./server";
import { SCENARIOS, type Scenario } from "./scenarios";
import {
  type Guard,
  IsCount,
  IsText,
  ListOf,
  ObjectWith,
} from "../../implementations/payment/guards";

interface Run extends Served {
  cpuMs: number;
  medianMs: number;
  outcomes: string[];
  totalMs: number;
}

const ROUNDS = 5;
const GIVE_UP_MS = 10_000;
const CERTIFICATE_VARIABLE = "ADYEN_BENCH_CERTIFICATE";
const STILL_WAITING = `still waiting after ${GIVE_UP_MS} ms`;

const IsReady = ObjectWith<{ port: number }>({ port: IsCount });
const IsServed = ObjectWith<Served>({
  connections: IsCount,
  payments: IsCount,
});
const IsRun = ObjectWith<Run>({
  connections: IsCount,
  cpuMs: IsCount,
  medianMs: IsCount,
  outcomes: ListOf(IsText),
  payments: IsCount,
  totalMs: IsCount,
});

function find<T>(named: Map<string, T>, name: string): T {
  const found = named.get(name);
  if (!found) throw new Error(`Unknown name: ${name}`);
  return found;
}

function next<T>(child: ChildProcess, isMessage: Guard<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    child.once("message", (message: Serializable) => {
      if (isMessage(message)) resolve(message);
      else reject(new Error(`Unexpected ${JSON.stringify(message)}`));
    });
    child.once("exit", () => reject(new Error("The process ended early")));
  });
}

function middle(values: number[]): number {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
}

async function outcomeOf(payment: Promise<string>): Promise<string> {
  const settled = payment.catch((error: unknown) => String(error));
  return Promise.race([settled, delay(GIVE_UP_MS, STILL_WAITING)]);
}

async function payAll(
  pay: Pay,
  { callers, calls, pauseMs }: Scenario,
): Promise<Omit<Run, keyof Served>> {
  const durations: number[] = [];
  const outcomes = new Set<string>();
  let left = calls;
  const caller = async () => {
    while (left > 0) {
      left -= 1;
      const start = performance.now();
      outcomes.add(await outcomeOf(pay(randomUUID())));
      durations.push(performance.now() - start);
      if (left > 0 && pauseMs > 0) await delay(pauseMs);
    }
  };
  const cpu = process.cpuUsage();
  const start = performance.now();
  await Promise.all(Array.from({ length: callers }, caller));
  const totalMs = performance.now() - start;
  const { system, user } = process.cpuUsage(cpu);
  return {
    cpuMs: (user + system) / 1000 / calls,
    medianMs: middle(durations),
    outcomes: [...outcomes],
    totalMs,
  };
}

async function serve(scenario: Scenario): Promise<void> {
  const certificate = process.env[CERTIFICATE_VARIABLE] ?? "";
  const { port, served } = await Serve(scenario, certificate);
  process.on("message", () => process.send?.(served()));
  process.send?.({ port });
}

async function measure(name: string, client: string): Promise<void> {
  const scenario = find(SCENARIOS, name);
  const server = fork(__filename, ["serve", name]);
  const { port } = await next(server, IsReady);
  const baseUrl = `https://localhost:${port}/v72`;
  const pay = find(ClientsFor(scenario.callers), client)(
    baseUrl,
    scenario.timeoutMs,
  );
  const paid = await payAll(pay, scenario);
  server.send("count");
  const run: Run = { ...paid, ...(await next(server, IsServed)) };
  server.kill();
  process.send?.(run, () => process.exit());
}

function spread(runs: Run[], read: (run: Run) => number, digits = 0): string {
  const values = runs.map(read);
  const [median, low, high] = [
    middle(values),
    Math.min(...values),
    Math.max(...values),
  ].map((value) => value.toFixed(digits));
  return low === high ? `${median}` : `${median} (${low} to ${high})`;
}

function print(name: string, calls: number, results: Map<string, Run[]>): void {
  const rows = [...results].map(([client, runs]) => [
    client,
    spread(runs, (run) => run.medianMs, 1),
    spread(runs, (run) => run.totalMs),
    spread(runs, (run) => run.cpuMs, 2),
    spread(runs, (run) => run.connections),
    `${spread(runs, (run) => run.payments)} of ${calls}`,
    [...new Set(runs.flatMap(({ outcomes }) => outcomes))].join(", "),
  ]);
  const heading = [
    "Client",
    "p50, ms",
    "Total, ms",
    "CPU per call, ms",
    "Connections",
    "Payments",
    "Outcome",
  ];
  const table = [heading, heading.map(() => "---"), ...rows]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");
  process.stdout.write(`\n### ${name}\n\n${table}\n`);
}

function issueCertificate(): string {
  const key = ["-newkey", "rsa:2048", "-nodes", "-keyout", "-"];
  const subject = ["-subj", "/CN=localhost"];
  const names = ["-addext", "subjectAltName=DNS:localhost"];
  return execFileSync(
    "openssl",
    ["req", "-x509", "-days", "2", ...key, ...subject, ...names],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
}

async function compare(names: string[]): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "adyen-bench-"));
  const authority = join(folder, "localhost.pem");
  const certificate = issueCertificate();
  writeFileSync(authority, certificate);
  const env = {
    ...process.env,
    [CERTIFICATE_VARIABLE]: certificate,
    NODE_EXTRA_CA_CERTS: authority,
  };
  for (const name of names) {
    const { callers, calls } = find(SCENARIOS, name);
    const results = new Map<string, Run[]>();
    for (let round = 0; round < ROUNDS; round += 1) {
      for (const client of ClientsFor(callers).keys()) {
        const run = fork(__filename, ["measure", name, client], {
          env,
        });
        const runs = results.get(client) ?? [];
        results.set(client, [...runs, await next(run, IsRun)]);
      }
    }
    print(name, calls, results);
  }
  rmSync(folder, { recursive: true });
}

async function main(): Promise<void> {
  const [role = "", name = "", client = ""] = process.argv.slice(2);
  if (role === "serve") await serve(find(SCENARIOS, name));
  else if (role === "measure") await measure(name, client);
  else await compare(role ? [role] : [...SCENARIOS.keys()]);
}

void main();
