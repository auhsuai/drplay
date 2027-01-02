// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";
import viLocale from "../../locales/vi/translation.json";

function resolveKey(
  locale: typeof en | typeof viLocale,
  key: string,
): string | undefined {
  let acc: unknown = locale;
  for (const part of key.split(".")) {
    acc =
      typeof acc === "object" && acc !== null
        ? (acc as Record<string, unknown>)[part]
        : undefined;
  }
  return typeof acc === "string" ? acc : undefined;
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      let value = resolveKey(en, key) ?? key;
      for (const [name, replacement] of Object.entries(options ?? {})) {
        value = value.replace(`{{${name}}}`, String(replacement));
      }
      return value;
    },
  }),
}));

import { SportsLiveBadge } from "./SportsLiveBadge";
import { sportsLatencySeconds } from "../../utils/sportsFormat";

afterEach(() => {
  cleanup();
});

describe("SportsLiveBadge — estimated live delay", () => {
  it("shows the estimated delay when a PDT-backed value exists", () => {
    render(<SportsLiveBadge clock="34'" latencyMs={12_400} />);
    expect(screen.getByTestId("sports-live-latency").textContent).toBe(
      "~12s delay",
    );
  });

  it("hides the delay line when the manifest has no PDT (null/undefined)", () => {
    const { rerender } = render(
      <SportsLiveBadge clock="34'" latencyMs={null} />,
    );
    expect(screen.queryByTestId("sports-live-latency")).toBeNull();

    rerender(<SportsLiveBadge clock="34'" latencyMs={undefined} />);
    expect(screen.queryByTestId("sports-live-latency")).toBeNull();

    rerender(<SportsLiveBadge clock="34'" latencyMs={Number.NaN} />);
    expect(screen.queryByTestId("sports-live-latency")).toBeNull();
  });

  it("clamps clock-skew negatives to zero seconds", () => {
    render(<SportsLiveBadge clock="34'" latencyMs={-3_000} />);
    expect(screen.getByTestId("sports-live-latency").textContent).toBe(
      "~0s delay",
    );
    expect(sportsLatencySeconds(-3_000)).toBe(0);
    expect(sportsLatencySeconds(null)).toBeNull();
  });

  it("has the latency copy in both en and vi locales", () => {
    expect(resolveKey(en, "sports.playback.latency")).toContain("{{seconds}}");
    expect(resolveKey(viLocale, "sports.playback.latency")).toContain(
      "{{seconds}}",
    );
  });
});
