import { describe, expect, it, vi } from "vitest";
import {
  BusyEventLoopCdpConnectError,
  makeEmptyBrowser,
  setupPwSessionConnectionTest,
  UnresponsiveCdpTargetError,
} from "./pw-session.connection.test-support.js";

const { connectOverCdpSpy, getChromeWebSocketUrlSpy, pwAi } = setupPwSessionConnectionTest();
const { listPagesViaPlaywright } = pwAi;

describe("pw-session cold connection diagnostics", () => {
  it("does not retry after identifying an unresponsive target", async () => {
    connectOverCdpSpy.mockRejectedValue(new UnresponsiveCdpTargetError(["STALLED-PAGE"]));
    getChromeWebSocketUrlSpy.mockImplementation(async (url) => ({ url }));

    await expect(
      listPagesViaPlaywright({ cdpPolicy: {}, cdpUrl: "http://127.0.0.1:9222" }),
    ).rejects.toThrow("STALLED-PAGE");

    expect(connectOverCdpSpy).toHaveBeenCalledOnce();
  });

  it("retries a cold attach after a busy event-loop timeout", async () => {
    vi.useFakeTimers();
    const bundle = makeEmptyBrowser();
    connectOverCdpSpy
      .mockRejectedValueOnce(
        new BusyEventLoopCdpConnectError({ maxMs: 600, totalMs: 600 }, ["STARVED-PAGE"]),
      )
      .mockResolvedValueOnce(bundle.browser);
    getChromeWebSocketUrlSpy.mockImplementation(async (url) => ({ url }));

    const listing = listPagesViaPlaywright({
      cdpPolicy: {},
      cdpUrl: "http://127.0.0.1:9222",
    });
    await vi.runAllTimersAsync();
    await expect(listing).resolves.toEqual([]);

    expect(connectOverCdpSpy).toHaveBeenCalledTimes(2);
  });
});
