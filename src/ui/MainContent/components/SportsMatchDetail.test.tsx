// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../../../db/db";
import type { SportsFixtureRow } from "../../../db/types";
import en from "../../../locales/en/translation.json";
import { useAuthStore } from "../../../store/authStore";
import { usePlayerStore } from "../../../store/playerStore";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { __resetSportsMatchSourcesForTests } from "../../../hooks/useSportsMatchSources";
import type { Track } from "../../../types";
import { SportsMatchDetail } from "./SportsMatchDetail";
import {
  __resetSportsRecordingStoreForTests,
  useSportsRecordingStore,
} from "../../../store/sportsRecordingStore";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string): string => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        acc =
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[part]
            : undefined;
      }
      return typeof acc === "string" ? acc : key;
    },
  }),
}));

const mockedInvoke = vi.mocked(invoke);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";
const NOW = new Date("2027-01-15T12:00:00Z").getTime();
const MIN = 60_000;

function fixture(overrides: Partial<SportsFixtureRow> = {}): SportsFixtureRow {
  return {
    accountId: ACCOUNT,
    id: "live1",
    kickoff: NOW - 30 * MIN,
    leagueKey: "epl",
    leagueName: "Premier League",
    countryCode: "gb-eng",
    homeTeam: "Real Madrid",
    awayTeam: "Arsenal",
    title: "Real Madrid vs Arsenal",
    kickoffUtc: new Date(NOW - 30 * MIN).toISOString(),
    status: "live",
    scoreHome: 1,
    scoreAway: 0,
    clock: "34'",
    sources: ["espn"],
    updatedAt: 1,
    ...overrides,
  };
}

function source(
  id: string,
  name: string,
  health: string | null,
  extra: Record<string, unknown> = {},
) {
  return { id, name, provider: "footybite", health, ...extra };
}

function sourcesPayload(
  sources: unknown[],
  state = "available",
  matchId = "live1",
) {
  return {
    matchId,
    state,
    checkedAt: "2026-12-30T00:00:00Z",
    sources,
  };
}

async function putFixture(row: SportsFixtureRow): Promise<void> {
  await db.sportsFixtures.put(row);
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  __resetSportsMatchSourcesForTests();
  usePlayerStore.setState({ errorInfo: null });
  setHhpandaGateEnabled(true);
  await putFixture(fixture());
  act(() => {
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  __resetSportsMatchSourcesForTests();
  usePlayerStore.setState({ errorInfo: null });
  setHhpandaGateEnabled(false);
  useAuthStore.setState({ activeAccountId: null });
});

describe("SportsMatchDetail multi-source list", () => {
  it("shows VN/EN language badges and sorts Vietnamese green first", async () => {
    mockedInvoke.mockResolvedValue(
      sourcesPayload([
        source("en1", "Alpha", "green", { language: "en" }),
        source("vi1", "Zulu", "green", { language: "vi" }),
      ]),
    );
    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-source-list")).toBeInTheDocument();
    });
    const items = screen.getAllByTestId("sports-source-item");
    expect(items.map((item) => item.getAttribute("data-source-id"))).toEqual([
      "vi1",
      "en1",
    ]);
    expect(
      within(items[0] as HTMLElement).getByTestId("sports-source-language")
        .textContent,
    ).toBe("VN");
    expect(
      within(items[1] as HTMLElement).getByTestId("sports-source-language")
        .textContent,
    ).toBe("EN");
  });
  it("loads and renders every source sorted green -> orange -> red -> unknown with LED + quality", async () => {
    mockedInvoke.mockResolvedValue(
      sourcesPayload([
        source("u1", "Unknown", null),
        source("r1", "Red One", "red", { healthReason: "unresolved_provider" }),
        source("o1", "Orange One", "orange", {
          qualityHint: "FHD",
          healthReason: "slow_segment",
        }),
        source("g2", "zeta", "green", {
          qualityHint: "4K",
          healthReason: "ok",
        }),
        source("g1", "Alpha", "green", { qualityHint: "HD" }),
      ]),
    );
    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);

    await waitFor(() => {
      expect(screen.getByTestId("sports-source-list")).toBeInTheDocument();
    });
    expect(mockedInvoke).toHaveBeenCalledWith("sports_match_sources", {
      matchId: "live1",
    });
    expect(screen.getByTestId("sports-detail-title").textContent).toBe(
      "Real Madrid vs Arsenal",
    );
    const items = screen.getAllByTestId("sports-source-item");
    expect(items.map((item) => item.getAttribute("data-source-name"))).toEqual([
      "Alpha",
      "zeta",
      "Orange One",
      "Red One",
      "Unknown",
    ]);
    expect(
      items.map((item) =>
        within(item).getByTestId("sports-source-led").getAttribute("data-led"),
      ),
    ).toEqual(["green", "green", "orange", "red", "red"]);

    const orange = items[2] as HTMLElement;
    expect(
      within(orange).getByTestId("sports-source-quality").textContent,
    ).toBe("FHD");
    const orangeLed = within(orange).getByTestId("sports-source-led");
    expect(orangeLed.getAttribute("aria-label")).toBe(en.sports.led.orange);
    expect(orangeLed.getAttribute("title")).toBe(
      `${en.sports.led.orange} — slow_segment`,
    );
    const unknownLed = within(items[4] as HTMLElement).getByTestId(
      "sports-source-led",
    );
    expect(unknownLed.getAttribute("aria-label")).toBe(en.sports.led.red);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
  });

  it("clicking a source starts live playback with a sports track and no next-step notice", async () => {
    mockedInvoke.mockResolvedValue(
      sourcesPayload([source("g1", "Alpha", "green", { qualityHint: "HD" })]),
    );
    const onPlay = vi.fn<(track: Track) => void>();
    render(
      <SportsMatchDetail
        matchId="live1"
        fallbackName="Fallback"
        onPlay={onPlay}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("sports-source-item")).toBeInTheDocument();
    });
    const item = screen.getByTestId("sports-source-item");
    expect(item.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(item);
    expect(item.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("sports-source-notice")).toBeNull();
    expect(item.className).toContain("ring-brand-primary");
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPlay.mock.calls[0]?.[0]).toMatchObject({
      id: "sports-src:live1:g1",
      source: "sports",
      title: "Real Madrid vs Arsenal",
      originalName: "Real Madrid vs Arsenal.mp4",
      sports: {
        matchId: "live1",
        sourceId: "g1",
        sourceName: "Alpha",
        leagueName: "Premier League",
        homeTeam: "Real Madrid",
        awayTeam: "Arsenal",
        status: "live",
        clock: "34'",
      },
    });
  });

  it("shows a play error for this match with a change-source action that clears the error", async () => {
    mockedInvoke.mockResolvedValue(
      sourcesPayload([source("g1", "Alpha", "green")]),
    );
    usePlayerStore.setState({
      errorInfo: {
        code: "sports_stream_error",
        message: en.sports.playback.source_unavailable,
        sportsMatchId: "live1",
      },
    });
    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-play-error")).toBeInTheDocument();
    });
    expect(screen.getByTestId("sports-play-error").textContent).toContain(
      en.sports.playback.source_unavailable,
    );
    fireEvent.click(screen.getByTestId("sports-play-change-source"));
    expect(usePlayerStore.getState().errorInfo).toBeNull();
  });

  it("renders pre_live and unavailable/empty states without fabricating sources", async () => {
    mockedInvoke.mockResolvedValueOnce(sourcesPayload([], "pre_live"));
    const view = render(
      <SportsMatchDetail matchId="live1" fallbackName="Fallback" />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("sports-sources-message").textContent).toBe(
        en.sports.sources.pre_live,
      );
    });
    expect(screen.queryByTestId("sports-source-list")).toBeNull();
    view.unmount();

    __resetSportsMatchSourcesForTests();
    mockedInvoke.mockResolvedValueOnce(sourcesPayload([], "unavailable"));
    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-sources-message").textContent).toBe(
        en.sports.sources.unavailable,
      );
    });
    expect(screen.queryByTestId("sports-source-item")).toBeNull();
  });

  it("shows a loading state while probing and a light error with retry keeping cached sources", async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    mockedInvoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-detail-title")).toBeInTheDocument();
    });
    await waitFor(
      () => {
        expect(
          screen.getByTestId("sports-sources-skeleton"),
        ).toBeInTheDocument();
      },
      { timeout: 1_500 },
    );
    await act(async () => {
      resolveFirst?.(sourcesPayload([source("g1", "Alpha", "green")]));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("sports-source-item")).toBeInTheDocument();
    });

    mockedInvoke.mockRejectedValueOnce("sports_match_sources failed");
    fireEvent.click(screen.getByTestId("sports-sources-refresh"));
    await waitFor(() => {
      expect(screen.getByTestId("sports-sources-error")).toBeInTheDocument();
    });
    expect(screen.getByTestId("sports-sources-error").textContent).toContain(
      en.sports.sources.load_failed,
    );
    expect(screen.getByTestId("sports-source-item")).toBeInTheDocument();

    mockedInvoke.mockResolvedValueOnce(
      sourcesPayload([source("g2", "Beta", "green")]),
    );
    fireEvent.click(screen.getByTestId("sports-sources-retry"));
    await waitFor(() => {
      expect(screen.queryByTestId("sports-sources-error")).toBeNull();
    });
    expect(screen.getByTestId("sports-source-name").textContent).toBe("Beta");
  });

  it("delays the sources skeleton, shows the slow hint after 10s and the existing error+retry on request timeout", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "Date",
      ],
    });
    vi.setSystemTime(NOW);
    let resolvePending: ((value: unknown) => void) | undefined;
    mockedInvoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );

    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);
    for (let i = 0; i < 10; i++) {
      if (screen.queryByTestId("sports-detail-title")) break;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    expect(screen.getByTestId("sports-detail-title")).toBeInTheDocument();

    // Inside the 300ms delay the skeleton is not shown yet.
    expect(screen.queryByTestId("sports-sources-skeleton")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299);
    });
    expect(screen.queryByTestId("sports-sources-skeleton")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByTestId("sports-sources-skeleton")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_700);
    });
    expect(screen.getByTestId("skeleton-slow-loading").textContent).toContain(
      "Still loading…",
    );

    // The existing request timeout (25s) resolves into the existing error +
    // retry UI before the generic 30s skeleton timeout can trigger.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    const error = screen.getByTestId("sports-sources-error");
    expect(error.textContent).toContain(en.sports.sources.load_failed);
    expect(screen.queryByTestId("skeleton-slow-loading")).toBeNull();

    const callsBeforeRetry = mockedInvoke.mock.calls.length;
    fireEvent.click(screen.getByTestId("sports-sources-retry"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockedInvoke.mock.calls.length).toBe(callsBeforeRetry + 1);
    resolvePending?.(sourcesPayload([source("g1", "Alpha", "green")]));
  });

  it("keeps refreshes silent when source data already exists", async () => {
    mockedInvoke.mockResolvedValueOnce(
      sourcesPayload([source("g1", "Alpha", "green")]),
    );
    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-source-item")).toBeInTheDocument();
    });

    let resolveRefresh: ((value: unknown) => void) | undefined;
    mockedInvoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    fireEvent.click(screen.getByTestId("sports-sources-refresh"));
    expect(screen.getByTestId("sports-source-item")).toBeInTheDocument();
    expect(screen.queryByTestId("sports-sources-skeleton")).toBeNull();
    expect(screen.queryByTestId("skeleton-slow-loading")).toBeNull();

    await act(async () => {
      resolveRefresh?.(sourcesPayload([source("g2", "Beta", "green")]));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("sports-source-name").textContent).toBe("Beta");
    });
  });

  it("does not invoke the command for finished or far-upcoming matches and shows clear notices", async () => {
    await db.sportsFixtures.clear();
    await putFixture(
      fixture({
        id: "far1",
        status: "upcoming",
        kickoff: NOW + 24 * 60 * MIN,
        scoreHome: undefined,
        scoreAway: undefined,
        clock: undefined,
      }),
    );
    const view = render(
      <SportsMatchDetail matchId="far1" fallbackName="Far match" />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("sports-sources-message").textContent).toBe(
        en.sports.sources.not_open_yet,
      );
    });
    expect(screen.queryByTestId("sports-sources-refresh")).toBeNull();
    expect(mockedInvoke).not.toHaveBeenCalled();
    view.unmount();

    await db.sportsFixtures.clear();
    await putFixture(
      fixture({
        id: "fin1",
        status: "finished",
        kickoff: NOW - 120 * MIN,
        scoreHome: 2,
        scoreAway: 1,
      }),
    );
    render(<SportsMatchDetail matchId="fin1" fallbackName="Finished" />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-sources-message").textContent).toBe(
        en.sports.sources.finished,
      );
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("auto-refreshes the source list every 60s and stops after unmount", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    mockedInvoke.mockResolvedValue(
      sourcesPayload([source("g1", "Alpha", "green")]),
    );
    const view = render(
      <SportsMatchDetail matchId="live1" fallbackName="Fallback" />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("sports-source-item")).toBeInTheDocument();
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    // Both the match clock (useSportsNow) and the sources hook tick at 60s.
    const refreshTicks = setIntervalSpy.mock.calls
      .filter((call) => call[1] === 60_000)
      .map((call) => call[0] as () => void);
    expect(refreshTicks.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      for (const tick of refreshTicks) tick();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
    view.unmount();
    const clearedIds = clearIntervalSpy.mock.calls.map((call) => call[0]);
    expect(clearedIds.length).toBeGreaterThanOrEqual(2);
    expect(setIntervalSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });

  it("stops probing and renders no source invoke when the gate turns off", async () => {
    mockedInvoke.mockResolvedValue(
      sourcesPayload([source("g1", "Alpha", "green")]),
    );
    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-source-item")).toBeInTheDocument();
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    act(() => {
      setHhpandaGateEnabled(false);
    });
    expect(screen.queryByTestId("sports-source-item")).toBeNull();
    expect(screen.queryByTestId("sports-sources-message")).toBeNull();
  });

  it("starts recording the picked source from a detail row and the best source from the header", async () => {
    __resetSportsRecordingStoreForTests();
    mockedInvoke.mockImplementation((command: string) => {
      if (command === "sports_match_sources") {
        return Promise.resolve(
          sourcesPayload([
            source("g1", "Alpha", "green", { language: "vi" }),
            source("g2", "Beta", "green", { language: "en" }),
          ]),
        );
      }
      if (command === "sports_recording_start") {
        return Promise.resolve({
          recordingId: "rec_1",
          matchId: "live1",
          matchName: "Real Madrid vs Arsenal",
          sourceId: "g1",
          sourceName: "Alpha",
          language: "vi",
          elapsedMs: 0,
          size: 0,
          status: "recording",
          diskLow: false,
        });
      }
      return Promise.resolve(undefined);
    });
    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-source-list")).toBeInTheDocument();
    });
    const rowRecords = screen.getAllByTestId("sports-source-record");
    expect(rowRecords.length).toBeGreaterThanOrEqual(1);
    const firstRecord = rowRecords[0];
    if (firstRecord === undefined)
      throw new Error("missing source record button");
    fireEvent.click(firstRecord);
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith("sports_recording_start", {
        matchId: "live1",
        sourceId: "g1",
        matchName: "Real Madrid vs Arsenal",
        homeTeam: "Real Madrid",
        awayTeam: "Arsenal",
        leagueName: "Premier League",
        kickoffUtc: new Date(NOW - 30 * MIN).toISOString(),
        scoreHome: 1,
        scoreAway: 0,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("sports-match-record")).toHaveAttribute(
        "aria-label",
        en.sports.recording.stop,
      );
    });
    expect(screen.getByTestId("sports-record-dot")).toBeInTheDocument();
    expect(screen.getByTestId("sports-record-elapsed")).toBeInTheDocument();
    __resetSportsRecordingStoreForTests();
    useSportsRecordingStore.setState({ recordings: [] });
  });

  it("starts recording the best green source from the match header", async () => {
    __resetSportsRecordingStoreForTests();
    mockedInvoke.mockImplementation((command: string) => {
      if (command === "sports_match_sources") {
        return Promise.resolve(
          sourcesPayload([source("g1", "Alpha", "green", { language: "vi" })]),
        );
      }
      if (command === "sports_recording_start") {
        return Promise.resolve({
          recordingId: "rec_2",
          matchId: "live1",
          matchName: "Real Madrid vs Arsenal",
          sourceId: "g1",
          sourceName: "Alpha",
          language: "vi",
          elapsedMs: 0,
          size: 0,
          status: "recording",
          diskLow: false,
        });
      }
      return Promise.resolve(undefined);
    });
    render(<SportsMatchDetail matchId="live1" fallbackName="Fallback" />);
    await waitFor(() => {
      expect(screen.getByTestId("sports-match-record")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("sports-match-record"));
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith("sports_recording_start", {
        matchId: "live1",
        matchName: "Real Madrid vs Arsenal",
        homeTeam: "Real Madrid",
        awayTeam: "Arsenal",
        leagueName: "Premier League",
        kickoffUtc: new Date(NOW - 30 * MIN).toISOString(),
        scoreHome: 1,
        scoreAway: 0,
      });
    });
    __resetSportsRecordingStoreForTests();
    useSportsRecordingStore.setState({ recordings: [] });
  });

  it("shows the live action row, watches the best source and records without triggering playback", async () => {
    __resetSportsRecordingStoreForTests();
    mockedInvoke.mockImplementation((command: string) => {
      if (command === "sports_match_sources") {
        return Promise.resolve(
          sourcesPayload([
            source("g1", "Alpha", "green", {
              language: "vi",
              qualityHint: "HD",
            }),
            source("g2", "Beta", "green", { language: "en" }),
          ]),
        );
      }
      if (command === "sports_recording_start") {
        return Promise.resolve({
          recordingId: "rec_action",
          matchId: "live1",
          matchName: "Real Madrid vs Arsenal",
          sourceId: "g1",
          sourceName: "Alpha",
          language: "vi",
          elapsedMs: 0,
          size: 0,
          status: "recording",
          diskLow: false,
        });
      }
      return Promise.resolve(undefined);
    });
    const onPlay = vi.fn<(track: Track) => void>();
    render(
      <SportsMatchDetail
        matchId="live1"
        fallbackName="Fallback"
        onPlay={onPlay}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("sports-source-list")).toBeInTheDocument();
    });
    expect(screen.getByTestId("sports-live-actions")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("sports-watch-best"));
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPlay.mock.calls[0]?.[0].sports).toMatchObject({
      matchId: "live1",
      sourceId: "g1",
      scoreHome: 1,
      scoreAway: 0,
    });

    expect(screen.getByTestId("sports-live-record-action")).toBeInTheDocument();

    onPlay.mockClear();
    const rowRecord = screen.getAllByTestId("sports-source-record")[0];
    if (rowRecord === undefined) throw new Error("missing row record button");
    fireEvent.click(rowRecord);
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith(
        "sports_recording_start",
        expect.objectContaining({ matchId: "live1", sourceId: "g1" }),
      );
    });
    expect(onPlay).not.toHaveBeenCalled();
    __resetSportsRecordingStoreForTests();
  });
});
