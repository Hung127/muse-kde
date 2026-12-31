/** URL guards for the privileged Muse window and the IPC bridge. Pure module (no Electron imports) so it is unit-testable. */

export function isMuseUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") {
      return false;
    }
    return url.hostname === "muse.ai" || url.hostname.endsWith(".muse.ai");
  } catch {
    return false;
  }
}

export function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const protocol = new URL(rawUrl).protocol;
    return protocol === "https:" || protocol === "http:" || protocol === "mailto:";
  } catch {
    return false;
  }
}

// muse.ai cannot load without a first-visit Meta "aymh" cookie/redirect cycle
// that hops through these three hosts and then returns to muse.ai:
//   muse.ai -> auth.muse.ai/aymh -> www.facebook.com/aymh/redirect-cycle
//   -> www.instagram.com/aymh/redirect-cycle -> auth.meta.com/aymh/redirect-cycle
//   -> auth.muse.ai/aymh -> muse.ai/?aymh_complete=1
// Only these exact hosts + paths are tolerated as top-level navigation. They
// are plain sandboxed web content: the preload bridge and all IPC handlers are
// restricted to https://muse.ai (isMuseUrl), with NO bootstrap exception.
const META_AYMH_HOSTS = new Set(["www.facebook.com", "www.instagram.com", "auth.meta.com"]);

export function isMetaAuthBootstrapUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || !META_AYMH_HOSTS.has(url.hostname)) {
      return false;
    }
    return url.pathname.startsWith("/aymh/redirect-cycle/");
  } catch {
    return false;
  }
}

export function isAllowedMainFrameUrl(rawUrl: string): boolean {
  return isMuseUrl(rawUrl) || isMetaAuthBootstrapUrl(rawUrl);
}

/**
 * IPC sender gate: only frames actually loaded from https://muse.ai (or a
 * subdomain) may use window.museLocal. The Meta auth bootstrap hosts are
 * deliberately NOT allowed here.
 */
export function isAllowedIpcSenderUrl(rawUrl: string): boolean {
  return isMuseUrl(rawUrl);
}
