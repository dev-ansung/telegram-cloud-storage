// The app logs one structured JSON line per request/cron run (§17).
// Tests capture those lines instead of printing them, so suites can
// assert what a log line does and does not contain.

import { beforeEach } from "vitest";

export const capturedLogs: string[] = [];

const realLog = console.log.bind(console);
console.log = (...args: unknown[]) => {
  if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith('{"event":')) {
    capturedLogs.push(args[0]);
    return;
  }
  realLog(...args);
};

beforeEach(() => {
  capturedLogs.length = 0;
});

/** All captured log lines as one string, for secret-absence checks. */
export function logText(): string {
  return capturedLogs.join("\n");
}
