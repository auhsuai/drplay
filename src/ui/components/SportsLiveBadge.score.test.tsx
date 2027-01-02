// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        acc =
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[part]
            : undefined;
      }
      let value = typeof acc === "string" ? acc : key;
      for (const [name, replacement] of Object.entries(options ?? {})) {
        value = value.split(`{{${name}}}`).join(String(replacement));
      }
      return value;
    },
  }),
}));

import { SportsLiveBadge } from "./SportsLiveBadge";

afterEach(() => {
  cleanup();
});

describe("SportsLiveBadge score + spinner", () => {
  it("shows the live score next to the match clock", () => {
    render(
      <SportsLiveBadge
        clock="34'"
        matchStatus="live"
        scoreHome={2}
        scoreAway={1}
      />,
    );
    expect(screen.getByTestId("sports-live-clock").textContent).toBe("34'");
    expect(screen.getByTestId("sports-live-score").textContent).toBe("2 - 1");
  });

  it("hides the score when missing or before kickoff", () => {
    const { rerender } = render(<SportsLiveBadge clock="34'" />);
    expect(screen.queryByTestId("sports-live-score")).toBeNull();
    rerender(
      <SportsLiveBadge
        clock="34'"
        matchStatus="upcoming"
        scoreHome={0}
        scoreAway={0}
      />,
    );
    expect(screen.queryByTestId("sports-live-score")).toBeNull();
  });

  it("renders a quiet spinner while buffering", () => {
    render(<SportsLiveBadge clock="34'" playbackStatus="buffering" />);
    expect(screen.getByTestId("sports-live-spinner")).toBeInTheDocument();
    expect(screen.getByTestId("sports-live-status").textContent).toBe(
      en.sports.playback.buffering,
    );
  });
});
