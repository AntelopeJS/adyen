import { createServer as createSecureServer } from "node:tls";
import { type Server, type Socket, connect, createServer } from "node:net";

import { StandIn } from "../standin";
import type { Scenario } from "./scenarios";
import { IsAddress } from "../standin/server";
import { MERCHANT_ACCOUNT } from "../constants";

export interface Served {
  connections: number;
  payments: number;
}

const HOST = "127.0.0.1";
const OK = 200;

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => {
    server.listen(0, HOST, resolve);
  });
  const address = server.address();
  if (!IsAddress(address)) throw new Error("No port to listen on");
  return address.port;
}

function passOn(from: Socket, to: Socket, delayMs: number): void {
  from.on("data", (chunk) => {
    setTimeout(() => to.writable && to.write(chunk), delayMs);
  });
  from.on("close", () => setTimeout(() => to.destroy(), delayMs));
  from.on("error", () => to.destroy());
}

function relayTo(port: number, delayMs: number) {
  return (client: Socket): void => {
    const upstream = connect({ port, host: HOST, noDelay: true });
    client.setNoDelay(true);
    passOn(client, upstream, delayMs);
    passOn(upstream, client, delayMs);
  };
}

export async function Serve(
  scenario: Scenario,
  certificate: string,
): Promise<{ port: number; served: () => Served }> {
  const standIn = new StandIn({ [MERCHANT_ACCOUNT]: "immediate" });
  const port = Number(new URL(await standIn.start()).port);
  standIn.server.latencyMs = scenario.thinkMs;
  if (scenario.isEndless) standIn.server.injectFault({ kind: "trickle" });
  const secure = createSecureServer(
    { cert: certificate, key: certificate },
    relayTo(port, 0),
  );
  const network = createServer(
    relayTo(await listen(secure), scenario.oneWayMs),
  );
  return {
    port: await listen(network),
    served: () => ({
      connections: standIn.server.connections,
      payments: standIn.server.calls.filter(
        ({ isReplay, status }) => status === OK && !isReplay,
      ).length,
    }),
  };
}
