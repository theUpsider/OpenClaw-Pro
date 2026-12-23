import { chromium } from "playwright-core";

export class UnresponsiveCdpTargetError extends Error {
  constructor(targetIds: string[]) {
    super(targetIds.join(", "));
  }
}

export class BusyEventLoopCdpConnectError extends Error {
  constructor(_delay: { maxMs: number; totalMs: number }, targetIds: string[] = []) {
    super(targetIds.join(", "));
    this.name = "BusyEventLoopCdpConnectError";
  }
}

/** Test transport that preserves the existing Playwright connection spies. */
export function connectOverCdpTransport(
  connectionUrl: string,
  opts: { timeout: number; headers: Record<string, string> },
) {
  return chromium.connectOverCDP(connectionUrl, {
    timeout: opts.timeout,
    headers: opts.headers,
  });
}
