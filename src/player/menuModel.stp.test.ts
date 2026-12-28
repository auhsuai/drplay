// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18next from "i18next";
import en from "../locales/en/translation.json";
import viLocale from "../locales/vi/translation.json";
import type { Track } from "../types";
import { usePlayerStore } from "../store/playerStore";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import type { StpPlaybackSource } from "../utils/sieutamphimPlayback";

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));

const toastMock = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../utils/simpleToast", () => toastMock);

const dialogMock = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => dialogMock);

const errorLogMock = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("../utils/errorLog", () => errorLogMock);

const busMock = vi.hoisted(() => ({ emitPlayerUi: vi.fn() }));
vi.mock("./playerUiBus", () => ({
  emitPlayerUi: busMock.emitPlayerUi,
  onPlayerUi: () => () => undefined,
}));

const audioEngineMock = vi.hoisted(() => ({ isMuted: vi.fn(() => false) }));
vi.mock("../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioEngineMock },
}));

const playbackMock = vi.hoisted(() => ({
  getCurrentStpPlayback: vi.fn(),
}));
vi.mock("../utils/sieutamphimPlayback", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../utils/sieutamphimPlayback")>();
  return {
    ...actual,
    getCurrentStpPlayback: playbackMock.getCurrentStpPlayback,
  };
});

const switchMock = vi.hoisted(() => ({
  switchStpPlayback: vi.fn(() => Promise.resolve(null)),
  isStpSwitchBusy: vi.fn(() => false),
}));
vi.mock("../utils/sieutamphimPlaybackSwitch", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../utils/sieutamphimPlaybackSwitch")>();
  return {
    ...actual,
    switchStpPlayback: switchMock.switchStpPlayback,
    isStpSwitchBusy: switchMock.isStpSwitchBusy,
  };
});

import {
  MENU_IDS,
  MENU_PREFIXES,
  buildContextMenuModel,
  buildStpMenuSnapshot,
  runMenuEntry,
  stpMenuQualityForPlayback,
  takeVideoMenuSnapshot,
} from "./menuModel";
import { item, snapshot } from "./menuModel.testUtils";
import type { PlayerCommandContext } from "./commands";
import type { AudioController } from "../lib/AudioController";

beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en }, vi: { translation: viLocale } },
    interpolation: { escapeValue: false },
  });
});

function makeStpTrack(): Track {
  return {
    id: "stp:show-a:tap-1",
    title: "Tập 1",
    artist: "hx",
    streamUrl: "http://127.0.0.1:45678/stream/cap-1/stp/sid-1/video.mp4",
    source: "sieutamphim",
    mimeType: "video/mp4",
    originalName: "Tập 1.mp4",
    stp: {
      slug: "show-a",
      ep: "tap-1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    },
  };
}

function makePlayback(
  overrides: Partial<StpPlaybackSource> = {},
): StpPlaybackSource {
  return {
    trackId: "stp:show-a:tap-1",
    slug: "show-a",
    ep: "tap-1",
    quality: "1080",
    engine: "hx",
    server: "hx",
    url: "http://127.0.0.1:45678/stream/cap-1/stp/sid-1/video.mp4",
    ...overrides,
  };
}

function makeCtx(): PlayerCommandContext {
  return {
    audio: {
      getCurrentTime: vi.fn(() => 0),
    } as unknown as AudioController,
    isFullscreen: false,
    toggleFullscreen: vi.fn(),
    toggleQueue: vi.fn(),
    isQueueOpen: false,
    selectTrack: vi.fn(),
    togglePlay: vi.fn(),
    next: vi.fn(),
    previous: vi.fn(),
    togglePlayMode: vi.fn(),
    setPlayMode: vi.fn(),
  };
}

function mockBackend(props: Record<string, unknown> = {}): void {
  tauriMocks.invoke.mockImplementation((command: string, args?: unknown) => {
    if (command === "mpv_get_property") {
      const prop = (args as { prop?: string } | undefined)?.prop ?? "";
      return Promise.resolve(prop in props ? props[prop] : null);
    }
    return Promise.resolve(undefined);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
  mockBackend();
  playbackMock.getCurrentStpPlayback.mockReturnValue(null);
  switchMock.isStpSwitchBusy.mockReturnValue(false);
  switchMock.switchStpPlayback.mockResolvedValue(null);
  usePlayerStore.setState({
    isPlaying: false,
    playMode: "normal",
    playbackQueue: [],
    originalQueue: [],
    currentTrack: null,
  });
});

describe("stpMenuQualityForPlayback", () => {
  it("defaults to 1080, maps hx quality and treats kp as 1080p", () => {
    expect(stpMenuQualityForPlayback(null)).toBe("1080");
    expect(stpMenuQualityForPlayback(makePlayback({ quality: "720" }))).toBe(
      "720",
    );
    expect(stpMenuQualityForPlayback(makePlayback({ quality: "360" }))).toBe(
      "360",
    );
    expect(
      stpMenuQualityForPlayback(
        makePlayback({ engine: "kp", server: "kp", quality: "360" }),
      ),
    ).toBe("1080");
  });
});

describe("buildStpMenuSnapshot", () => {
  it("returns null for non-STP tracks, null tracks or when the gate is off", () => {
    const driveTrack: Track = {
      id: "drive-1",
      title: "Song",
      artist: "Artist",
      streamUrl: "/drive-stream/drive-1",
    };
    expect(
      buildStpMenuSnapshot({
        track: driveTrack,
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toBeNull();
    expect(
      buildStpMenuSnapshot({
        track: makeStpTrack(),
        gateEnabled: false,
        playback: null,
        busy: false,
      }),
    ).toBeNull();
    expect(
      buildStpMenuSnapshot({
        track: null,
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toBeNull();
  });

  it("defaults to 1080 when there is no live session and reflects live quality/busy", () => {
    expect(
      buildStpMenuSnapshot({
        track: makeStpTrack(),
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toEqual({ quality: "1080", busy: false });

    expect(
      buildStpMenuSnapshot({
        track: makeStpTrack(),
        gateEnabled: true,
        playback: makePlayback({ quality: "720" }),
        busy: true,
      }),
    ).toEqual({ quality: "720", busy: true });

    // Playback state belonging to another track is ignored.
    expect(
      buildStpMenuSnapshot({
        track: makeStpTrack(),
        gateEnabled: true,
        playback: makePlayback({ trackId: "stp:other", quality: "360" }),
        busy: false,
      }),
    ).toEqual({ quality: "1080", busy: false });
  });
});

describe("buildContextMenuModel — SieuTamPhim Nguồn phát section", () => {
  it("omits the section when the snapshot has no stp state", () => {
    const entries = buildContextMenuModel("full", snapshot({ stp: null }));
    expect(
      entries.some(
        (entry) => entry.kind === "item" && entry.id.startsWith("menu:stp"),
      ),
    ).toBe(false);
  });

  it("shows quality options 1080p/720p/360p with the current selection checked", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({ stp: { quality: "720", busy: false } }),
    );

    const source = item(entries, MENU_IDS.stpSource);
    expect(source.label).toBe("Playback source");
    expect(source.enabled).toBe(true);
    expect(item(entries, MENU_IDS.stpQuality).label).toBe("Quality");
    expect(item(entries, `${MENU_PREFIXES.stpQuality}1080`).label).toBe(
      "1080p",
    );
    expect(item(entries, `${MENU_PREFIXES.stpQuality}720`).label).toBe("720p");
    expect(item(entries, `${MENU_PREFIXES.stpQuality}360`).label).toBe("360p");
    expect(item(entries, `${MENU_PREFIXES.stpQuality}720`).checked).toBe(true);
    expect(item(entries, `${MENU_PREFIXES.stpQuality}1080`).checked).toBe(
      false,
    );
    expect(item(entries, `${MENU_PREFIXES.stpQuality}360`).checked).toBe(false);

    const next = buildContextMenuModel(
      "full",
      snapshot({ stp: { quality: "1080", busy: false } }),
    );
    expect(item(next, `${MENU_PREFIXES.stpQuality}1080`).checked).toBe(true);
  });

  it("disables the section while a switch is busy", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({ stp: { quality: "1080", busy: true } }),
    );
    expect(item(entries, MENU_IDS.stpSource).enabled).toBe(false);
    expect(item(entries, MENU_IDS.stpQuality).enabled).toBe(false);
    expect(item(entries, `${MENU_PREFIXES.stpQuality}720`).enabled).toBe(false);
  });

  it("has Vietnamese labels", async () => {
    await i18next.changeLanguage("vi");
    try {
      const entries = buildContextMenuModel(
        "full",
        snapshot({ stp: { quality: "1080", busy: false } }),
      );
      expect(item(entries, MENU_IDS.stpSource).label).toBe("Nguồn phát");
      expect(item(entries, MENU_IDS.stpQuality).label).toBe("Chất lượng");
    } finally {
      await i18next.changeLanguage("en");
    }
  });
});

describe("takeVideoMenuSnapshot — stp state", () => {
  it("is null for a non-STP current track", async () => {
    usePlayerStore.setState({
      currentTrack: {
        id: "drive-1",
        title: "Song",
        artist: "Artist",
        streamUrl: "/drive-stream/drive-1",
      },
    });
    const snap = await takeVideoMenuSnapshot(false);
    expect(snap.stp).toBeNull();
  });

  it("is null when the gate is off even for an STP track", async () => {
    setHhpandaGateEnabled(false);
    usePlayerStore.setState({ currentTrack: makeStpTrack() });
    const snap = await takeVideoMenuSnapshot(false);
    expect(snap.stp).toBeNull();
  });

  it("reflects gate ON + live playback + busy flag", async () => {
    usePlayerStore.setState({ currentTrack: makeStpTrack() });
    playbackMock.getCurrentStpPlayback.mockReturnValue(
      makePlayback({ quality: "720" }),
    );
    switchMock.isStpSwitchBusy.mockReturnValue(true);

    const snap = await takeVideoMenuSnapshot(false);

    expect(snap.stp).toEqual({ quality: "720", busy: true });
  });
});

describe("runMenuEntry — SieuTamPhim quality", () => {
  it("dispatches the chosen explicit quality", async () => {
    const track = makeStpTrack();
    usePlayerStore.setState({ currentTrack: track });
    const ctx = makeCtx();

    await runMenuEntry(`${MENU_PREFIXES.stpQuality}720`, ctx, snapshot());

    expect(switchMock.switchStpPlayback).toHaveBeenCalledWith(track, {
      quality: "720",
    });
  });

  it("rejects malformed values and missing current track", async () => {
    const ctx = makeCtx();
    await expect(
      runMenuEntry(`${MENU_PREFIXES.stpQuality}4k`, ctx, snapshot()),
    ).rejects.toThrow(/STP quality/i);
    await expect(
      runMenuEntry(`${MENU_PREFIXES.stpQuality}720`, ctx, snapshot()),
    ).rejects.toThrow(/No current track for STP switch/i);
  });
});
