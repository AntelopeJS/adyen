export interface Scenario {
  oneWayMs: number;
  thinkMs: number;
  calls: number;
  callers: number;
  pauseMs: number;
  timeoutMs: number;
  isEndless: boolean;
}

const BASE: Scenario = {
  oneWayMs: 20,
  thinkMs: 0,
  calls: 30,
  callers: 1,
  pauseMs: 0,
  timeoutMs: 30_000,
  isEndless: false,
};

export const SCENARIOS = new Map<string, Scenario>([
  ["overhead", { ...BASE, oneWayMs: 0, calls: 1500 }],
  ["sequence", BASE],
  ["quiet", { ...BASE, calls: 3, pauseMs: 6000 }],
  ["burst", { ...BASE, thinkMs: 100, calls: 320, callers: 32 }],
  ["endless", { ...BASE, calls: 1, timeoutMs: 1500, isEndless: true }],
]);
