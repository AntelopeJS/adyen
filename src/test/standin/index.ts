import { type CaptureSetting, Platform } from "./platform";
import { StandInServer } from "./server";
import { WebhookQueue } from "./webhooks";

export const STAND_IN_API_KEY = "stand-in-api-key";

const API_PATH = "/v72";
const REDIRECT_PAGE = "redirect";
const REGISTRY = Symbol.for("antelopejs.adyen.stand-in");

export class StandIn {
  readonly webhooks = new WebhookQueue();
  readonly platform: Platform;
  readonly server: StandInServer;
  private origin = "";

  constructor(merchants: Record<string, CaptureSetting>) {
    this.platform = new Platform(
      new Map(Object.entries(merchants)),
      this.webhooks,
      () => this.origin,
    );
    this.server = new StandInServer(
      STAND_IN_API_KEY,
      (call) => this.platform.handle(call),
      (path, query) => {
        const [, page, id = ""] = path.split("/");
        const isAuthenticated = query.get("authenticated") !== "false";
        return (
          page === REDIRECT_PAGE &&
          this.platform.visitRedirect(id, isAuthenticated)
        );
      },
    );
  }

  async start(): Promise<string> {
    this.origin = await this.server.start();
    return `${this.origin}${API_PATH}`;
  }

  stop(): Promise<void> {
    return this.server.stop();
  }
}

type Registry = Record<symbol, StandIn | undefined>;

export function RegisterStandIn(standIn: StandIn | undefined): void {
  const registry: Registry = globalThis;
  registry[REGISTRY] = standIn;
}

export function CurrentStandIn(): StandIn | undefined {
  const registry: Registry = globalThis;
  return registry[REGISTRY];
}
