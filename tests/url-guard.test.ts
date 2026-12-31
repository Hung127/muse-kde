import { describe, expect, it } from "vitest";
import {
  isAllowedExternalUrl,
  isAllowedIpcSenderUrl,
  isAllowedMainFrameUrl,
  isMetaAuthBootstrapUrl,
  isMuseUrl,
} from "../src/main/url-guard.js";

describe("url guards", () => {
  it("recognises muse.ai and subdomains over https only", () => {
    expect(isMuseUrl("https://muse.ai/")).toBe(true);
    expect(isMuseUrl("https://app.muse.ai/chat")).toBe(true);
    expect(isMuseUrl("http://muse.ai/")).toBe(false);
    expect(isMuseUrl("https://evil-muse.ai/")).toBe(false);
    expect(isMuseUrl("https://muse.ai.evil.com/")).toBe(false);
    expect(isMuseUrl("not a url")).toBe(false);
  });

  it("IPC sender gate is muse.ai-only, with no Meta bootstrap exception", () => {
    expect(isAllowedIpcSenderUrl("https://muse.ai/")).toBe(true);
    expect(isAllowedIpcSenderUrl("https://auth.muse.ai/aymh")).toBe(true);
    expect(isAllowedIpcSenderUrl("https://www.facebook.com/aymh/redirect-cycle/x")).toBe(false);
    expect(isAllowedIpcSenderUrl("https://auth.meta.com/aymh/redirect-cycle/x")).toBe(false);
    expect(isAllowedIpcSenderUrl("https://example.com/")).toBe(false);
  });

  it("main-frame navigation allows the narrow Meta bootstrap exception", () => {
    expect(isMetaAuthBootstrapUrl("https://www.facebook.com/aymh/redirect-cycle/abc")).toBe(true);
    expect(isMetaAuthBootstrapUrl("https://www.facebook.com/login")).toBe(false);
    expect(isAllowedMainFrameUrl("https://www.instagram.com/aymh/redirect-cycle/x")).toBe(true);
    expect(isAllowedMainFrameUrl("https://example.com/")).toBe(false);
  });

  it("external links are http/https/mailto only", () => {
    expect(isAllowedExternalUrl("https://example.com")).toBe(true);
    expect(isAllowedExternalUrl("mailto:a@b.c")).toBe(true);
    expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
  });
});
