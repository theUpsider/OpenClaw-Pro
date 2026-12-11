import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDownloadDenyRegistry, setDownloadDenyForCdpUrl } from "./download-policy.js";
import {
  makeEmptyBrowser,
  setupPwSessionConnectionTest,
} from "./pw-session.connection.test-support.js";

const { connectOverCdpSpy, getChromeWebSocketUrlSpy, pwAi } = setupPwSessionConnectionTest();
const { listPagesViaPlaywright } = pwAi;

const cdpUrl = "http://127.0.0.1:9222";

beforeEach(() => {
  getChromeWebSocketUrlSpy.mockImplementation(async (url) => ({ url }));
});

afterEach(() => {
  clearDownloadDenyRegistry();
});

function makeBrowserWithDenySession() {
  const fixture = makeEmptyBrowser();
  const sent: Array<{ method: string; params: unknown }> = [];
  const newBrowserCDPSession = vi.fn(async () => ({
    send: async (method: string, params: unknown) => {
      sent.push({ method, params });
    },
    detach: async () => {},
  }));
  Object.assign(fixture.browser, { newBrowserCDPSession });
  return { ...fixture, sent, newBrowserCDPSession };
}

describe("pw-session download deny enforcement", () => {
  it("denies downloads through connectBrowser for a deny-marked endpoint", async () => {
    const fixture = makeBrowserWithDenySession();
    connectOverCdpSpy.mockImplementation(async () => fixture.browser);
    setDownloadDenyForCdpUrl(cdpUrl, true);
    await listPagesViaPlaywright({ cdpPolicy: {}, cdpUrl });
    expect(fixture.sent).toContainEqual({
      method: "Browser.setDownloadBehavior",
      params: { behavior: "deny" },
    });
  });

  it("leaves download behavior untouched for an unmarked endpoint", async () => {
    const fixture = makeBrowserWithDenySession();
    connectOverCdpSpy.mockImplementation(async () => fixture.browser);
    await listPagesViaPlaywright({ cdpPolicy: {}, cdpUrl });
    // The attach opens CDP sessions for its own probing; only the download
    // command must be absent for an unmarked profile.
    expect(fixture.sent.some((entry) => entry.method === "Browser.setDownloadBehavior")).toBe(
      false,
    );
  });
});
