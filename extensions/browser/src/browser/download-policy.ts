import type { Browser, CDPSession } from "playwright-core";
import { normalizeCdpUrl } from "./pw-session-state.js";

// Hard download-deny for a profile, enforced at the CDP transport, independent
// of any container layout or managed Chrome policy.
//
// When the browser plugin attaches to a CDP endpoint, Playwright installs
// `Browser.setDownloadBehavior { behavior: "allowAndName", downloadPath: <artifactsDir> }`
// for the default context. That DevTools download delegate replaces the Chrome
// delegate where a managed policy such as `DownloadRestrictions: 3` lives, so
// the policy alone does NOT block plugin-driven downloads (finding N-3).
//
// Profiles that must never write downloads to the host mark their CDP endpoint
// here; every connection then re-asserts `Browser.setDownloadBehavior
// { behavior: "deny" }`, which overrides Playwright's per-context "allowAndName".
//
// The deny is owned by a live CDP session: Chromium clears a session's download
// override when that session is disposed, so the session is kept alive for the
// whole connection lifetime and never detached here (verified against Chrome
// 153: detaching the session re-opened the download, keeping it denied it).
const downloadDenyByCdpUrl = new Set<string>();
const denySessionByBrowser = new WeakMap<Browser, CDPSession>();

/** Raised when a deny-marked endpoint cannot be forced to "deny"; the CDP
 * connection must not be reused, or a download could slip through. */
export class DownloadDenyEnforcementError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DownloadDenyEnforcementError";
  }
}

/** Record whether the profile at this CDP endpoint must hard-deny downloads. */
export function setDownloadDenyForCdpUrl(cdpUrl: string, deny: boolean): void {
  const key = normalizeCdpUrl(cdpUrl);
  if (!key) {
    return;
  }
  if (deny) {
    downloadDenyByCdpUrl.add(key);
  } else {
    downloadDenyByCdpUrl.delete(key);
  }
}

export function isDownloadDenyEnabledForCdpUrl(cdpUrl: string): boolean {
  const key = normalizeCdpUrl(cdpUrl);
  return key ? downloadDenyByCdpUrl.has(key) : false;
}

/** Drop all registrations; used by tests and profile reconciliation. */
export function clearDownloadDenyRegistry(): void {
  downloadDenyByCdpUrl.clear();
}

/**
 * Replace the whole registration set from the current config, so URLs of
 * profiles that were removed or changed no longer deny. A URL is registered
 * when any of the supplied endpoints requires the deny (fail-closed when two
 * profiles share one endpoint).
 */
export function replaceDownloadDenyRegistry(cdpUrls: Iterable<string>): void {
  const next = new Set<string>();
  for (const cdpUrl of cdpUrls) {
    const key = normalizeCdpUrl(cdpUrl);
    if (key) {
      next.add(key);
    }
  }
  downloadDenyByCdpUrl.clear();
  for (const key of next) {
    downloadDenyByCdpUrl.add(key);
  }
}

/**
 * Force Chrome's download behavior to "deny" and keep the owning CDP session
 * alive so Chromium does not clear the override. Idempotent per browser: the
 * first successful enforcement wins for the lifetime of the connection.
 */
export async function enforceDownloadDeny(browser: Browser): Promise<void> {
  if (denySessionByBrowser.has(browser)) {
    return;
  }
  const session = await browser.newBrowserCDPSession();
  try {
    await session.send("Browser.setDownloadBehavior", { behavior: "deny" });
  } catch (error) {
    await session.detach().catch(() => {});
    throw new DownloadDenyEnforcementError("Could not force CDP download deny", {
      cause: error,
    });
  }
  denySessionByBrowser.set(browser, session);
}

/** Enforce the deny for the profile at this endpoint when it is registered. */
export async function ensureDownloadDenyForCdpUrl(
  cdpUrl: string,
  browser: Browser,
): Promise<void> {
  if (!isDownloadDenyEnabledForCdpUrl(cdpUrl)) {
    return;
  }
  await enforceDownloadDeny(browser);
}
