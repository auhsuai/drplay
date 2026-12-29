// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { drplayProtocolUrl } from "./drplayProtocol";

const originalUserAgent = navigator.userAgent;

function setUserAgent(value: string): void {
  Object.defineProperty(window.navigator, "userAgent", {
    value,
    configurable: true,
  });
}

afterEach(() => {
  setUserAgent(originalUserAgent);
});

describe("drplayProtocolUrl", () => {
  it("uses the http://drplay.localhost origin on Windows (WebView2 workaround)", () => {
    setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/130.0",
    );
    expect(drplayProtocolUrl("hhpanda-cover?path=a.jpg")).toBe(
      "http://drplay.localhost/hhpanda-cover?path=a.jpg",
    );
  });

  it("uses the drplay://localhost origin on non-Windows runtimes", () => {
    setUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36");
    expect(drplayProtocolUrl("stp-cover?path=a.webp")).toBe(
      "drplay://localhost/stp-cover?path=a.webp",
    );
  });
});
