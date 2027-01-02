// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../../types";
import en from "../../../locales/en/translation.json";
import type { SportsMatchSources } from "../../../utils/sportsSources";

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      acc =
        typeof acc === "object" && acc !== null
          ? (acc as Record<string, unknown>)[part]
          : undefined;
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

const sourcesMock = vi.hoisted(() => ({
  value: {
    active: true,
    data: null as SportsMatchSources | null,
    loading: false,
    refreshing: false,
    error: false,
    refreshNow: vi.fn(),
    retry: vi.fn(),
  },
}));
const switchMock = vi.hoisted(() => vi.fn(() => Promise.resolve(true)));

vi.mock("../../../hooks/useSportsMatchSources", () => ({
  useSportsMatchSources: () => sourcesMock.value,
}));
vi.mock("../../../utils/sportsSourceSwitch", () => ({
  switchSportsSourceManually: switchMock,
}));

import { SportsSourcePanel } from "./SportsSourcePanel";

const TRACK: Track = {
  id: "sports-src:m1:ss_alpha",
  title: "Real Madrid vs Arsenal",
  artist: "Premier League · Alpha",
  streamUrl: "http://127.0.0.1:45678/stream/cap-1/sports/sid-a/entry.m3u8",
  source: "sports",
  originalName: "Real Madrid vs Arsenal.mp4",
  sports: {
    matchId: "m1",
    sourceId: "ss_alpha",
    sourceName: "Alpha",
    leagueName: "Premier League",
    homeTeam: "Real Madrid",
    awayTeam: "Arsenal",
    status: "live",
    clock: "34'",
  },
};

function payload(sources: SportsMatchSources["sources"]): SportsMatchSources {
  return {
    matchId: "m1",
    state: "available",
    checkedAt: "2027-01-02T00:00:00Z",
    sources,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sourcesMock.value = {
    active: true,
    data: payload([
      { id: "ss_red", name: "Red", provider: "footybite", health: "red" },
      { id: "ss_beta", name: "Beta", provider: "footybite", health: "green" },
      { id: "ss_alpha", name: "Alpha", provider: "footybite", health: "green" },
    ]),
    loading: false,
    refreshing: false,
    error: false,
    refreshNow: vi.fn(),
    retry: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
});

describe("SportsSourcePanel", () => {
  it("lists sources with LED states and marks the current source clearly", () => {
    render(<SportsSourcePanel currentTrack={TRACK} />);

    const panel = screen.getByTestId("sports-source-panel");
    expect(panel.textContent).toContain(en.sports.playback.current_source);
    expect(panel.textContent).toContain("Alpha");

    const items = screen.getAllByTestId("sports-nowplaying-source-item");
    expect(items.map((item) => item.getAttribute("data-source-id"))).toEqual([
      "ss_alpha",
      "ss_beta",
      "ss_red",
    ]);
    expect(items.map((item) => item.getAttribute("aria-pressed"))).toEqual([
      "true",
      "false",
      "false",
    ]);
    expect(
      within(items[2] as HTMLElement)
        .getByTestId("sports-nowplaying-source-led")
        .getAttribute("data-led"),
    ).toBe("red");
  });

  it("shows VN/EN language badges and sorts Vietnamese green first", () => {
    sourcesMock.value = {
      ...sourcesMock.value,
      data: payload([
        {
          id: "ss_en",
          name: "Alpha",
          provider: "footybite",
          health: "green",
          language: "en",
        },
        {
          id: "ss_vi",
          name: "Zulu",
          provider: "footybite",
          health: "green",
          language: "vi",
        },
      ]),
    };
    render(<SportsSourcePanel currentTrack={TRACK} />);
    const items = screen.getAllByTestId("sports-nowplaying-source-item");
    expect(items.map((item) => item.getAttribute("data-source-id"))).toEqual([
      "ss_vi",
      "ss_en",
    ]);
    expect(
      within(items[0] as HTMLElement).getByTestId(
        "sports-nowplaying-source-language",
      ).textContent,
    ).toBe("VN");
    expect(
      within(items[1] as HTMLElement).getByTestId(
        "sports-nowplaying-source-language",
      ).textContent,
    ).toBe("EN");
  });

  it("switches source manually in place without leaving the player surface", () => {
    render(<SportsSourcePanel currentTrack={TRACK} />);

    const beta = screen
      .getAllByTestId("sports-nowplaying-source-item")
      .find((item) => item.getAttribute("data-source-id") === "ss_beta");
    expect(beta).toBeDefined();
    fireEvent.click(beta as HTMLElement);

    expect(switchMock).toHaveBeenCalledWith(TRACK, {
      id: "ss_beta",
      name: "Beta",
      provider: "footybite",
      health: "green",
    });
    expect(screen.getByTestId("sports-source-panel")).toBeInTheDocument();
  });
});
