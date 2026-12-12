import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearDownloadDenyRegistry,
  enforceDownloadDeny,
  ensureDownloadDenyForCdpUrl,
  isDownloadDenyEnabledForCdpUrl,
  replaceDownloadDenyRegistry,
  setDownloadDenyForCdpUrl,
} from "./download-policy.js";

function makeBrowser() {
  const sent: Array<{ method: string; params: unknown }> = [];
  const detach = vi.fn(async () => {});
  const send = vi.fn(async (method: string, params: unknown) => {
    sent.push({ method, params });
  });
  const newBrowserCDPSession = vi.fn(async () => ({ send, detach }));
  return { browser: { newBrowserCDPSession } as never, sent, detach, newBrowserCDPSession };
}

afterEach(() => {
  clearDownloadDenyRegistry();
});

describe("browser download deny policy", () => {
  it("tracks deny per normalized CDP url", () => {
    expect(isDownloadDenyEnabledForCdpUrl("http://127.0.0.1:9223/")).toBe(false);
    setDownloadDenyForCdpUrl("http://127.0.0.1:9223/", true);
    expect(isDownloadDenyEnabledForCdpUrl("http://127.0.0.1:9223")).toBe(true);
    setDownloadDenyForCdpUrl("http://127.0.0.1:9223", false);
    expect(isDownloadDenyEnabledForCdpUrl("http://127.0.0.1:9223/")).toBe(false);
  });

  it("rebuilds the registry so removed endpoints stop denying", () => {
    setDownloadDenyForCdpUrl("http://127.0.0.1:9223", true);
    setDownloadDenyForCdpUrl("http://127.0.0.1:9224", true);
    replaceDownloadDenyRegistry(["http://127.0.0.1:9223/"]);
    expect(isDownloadDenyEnabledForCdpUrl("http://127.0.0.1:9223")).toBe(true);
    expect(isDownloadDenyEnabledForCdpUrl("http://127.0.0.1:9224")).toBe(false);
  });

  it("ignores empty endpoints", () => {
    setDownloadDenyForCdpUrl("", true);
    expect(isDownloadDenyEnabledForCdpUrl("")).toBe(false);
  });

  it("forces Chrome download behavior to deny and keeps the owning session alive", async () => {
    const fixture = makeBrowser();
    await enforceDownloadDeny(fixture.browser);
    expect(fixture.sent).toEqual([
      { method: "Browser.setDownloadBehavior", params: { behavior: "deny" } },
    ]);
    // Detaching the session lets Chromium clear the override, so it must stay open.
    expect(fixture.detach).not.toHaveBeenCalled();
  });

  it("only enforces for registered endpoints and only once per browser", async () => {
    const fixture = makeBrowser();
    await ensureDownloadDenyForCdpUrl("http://127.0.0.1:9223", fixture.browser);
    expect(fixture.newBrowserCDPSession).not.toHaveBeenCalled();
    setDownloadDenyForCdpUrl("http://127.0.0.1:9223", true);
    await ensureDownloadDenyForCdpUrl("http://127.0.0.1:9223/", fixture.browser);
    await ensureDownloadDenyForCdpUrl("http://127.0.0.1:9223", fixture.browser);
    expect(fixture.newBrowserCDPSession).toHaveBeenCalledOnce();
  });
});
