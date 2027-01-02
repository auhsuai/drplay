import { describe, expect, it } from "vitest";
import en from "../locales/en/translation.json";
import viLocale from "../locales/vi/translation.json";
import { buildAutoSwitchToastMessage } from "./sportsPlaybackNotice";

function makeT(locale: typeof en) {
  return (key: string, options?: Record<string, unknown>): string => {
    let value = key;
    let acc: unknown = locale;
    for (const part of key.split(".")) {
      acc =
        typeof acc === "object" && acc !== null
          ? (acc as Record<string, unknown>)[part]
          : undefined;
    }
    if (typeof acc === "string") value = acc;
    for (const [name, replacement] of Object.entries(options ?? {})) {
      value = value.split(`{{${name}}}`).join(String(replacement));
    }
    return value;
  };
}

describe("buildAutoSwitchToastMessage", () => {
  it("names the old and new source and includes the PDT latency when known", () => {
    const message = buildAutoSwitchToastMessage(makeT(en), {
      from: "VN-GaVang",
      to: "EN-Sky",
      latencyMs: 12_400,
    });
    expect(message).toContain("VN-GaVang");
    expect(message).toContain("EN-Sky");
    expect(message).toContain("~12s delay");
  });

  it("omits the latency number when no PDT estimate exists", () => {
    const message = buildAutoSwitchToastMessage(makeT(en), {
      from: "VN-GaVang",
      to: "EN-Sky",
      latencyMs: null,
    });
    expect(message).toContain("VN-GaVang");
    expect(message).toContain("EN-Sky");
    expect(message).not.toMatch(/\d+s/);
  });

  it("has localized copy for both locales", () => {
    expect(
      buildAutoSwitchToastMessage(makeT(viLocale), {
        from: "A",
        to: "B",
        latencyMs: null,
      }),
    ).toContain("B");
  });
});
