// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

import { usePlayerStore } from "../../store/playerStore";
import {
  SPORTS_LONG_BUFFER_MS,
  SportsPlaybackNotice,
} from "./SportsPlaybackNotice";

beforeEach(() => {
  vi.useFakeTimers();
  usePlayerStore.setState({
    sportsLastSwitch: null,
    sportsLiveLatencyMs: null,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("SportsPlaybackNotice", () => {
  it("shows which source was switched to and from", () => {
    usePlayerStore.setState({
      sportsLastSwitch: { from: "VN-GaVang", to: "EN-Sky", at: 1 },
    });
    render(<SportsPlaybackNotice isBuffering={false} />);
    const line = screen.getByTestId("sports-weak-status-line");
    expect(line.textContent).toContain("VN-GaVang");
    expect(line.textContent).toContain("EN-Sky");
  });

  it("shows a high-latency status line when the stream is weak", () => {
    usePlayerStore.setState({ sportsLiveLatencyMs: 18_000 });
    render(<SportsPlaybackNotice isBuffering={false} />);
    expect(screen.getByTestId("sports-weak-status-line").textContent).toContain(
      "18",
    );
  });

  it("shows a buffering-long line only after the delay and cleans up its timer", () => {
    const { unmount } = render(<SportsPlaybackNotice isBuffering />);
    expect(screen.queryByTestId("sports-weak-status-line")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(SPORTS_LONG_BUFFER_MS);
    });
    expect(screen.getByTestId("sports-weak-status-line").textContent).toBe(
      en.sports.playback.notice_buffering_long,
    );
    unmount();
  });
});
