// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18next from "i18next";
import en from "../locales/en/translation.json";
import viLocale from "../locales/vi/translation.json";
import type { Track } from "../types";
import { usePlayerStore } from "../store/playerStore";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { setHhpandaPreference } from "../utils/hhpandaPreferences";
import type { HhpandaPlaybackSource } from "../utils/hhpandaPlayback";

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
  getCurrentHhpandaPlayback: vi.fn(),
}));
vi.mock("../utils/hhpandaPlayback", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../utils/hhpandaPlayback")>();
  return {
    ...actual,
    getCurrentHhpandaPlayback: playbackMock.getCurrentHhpandaPlayback,
  };
});

const switchMock = vi.hoisted(() => ({
  switchHhpandaPlayback: vi.fn(() => Promise.resolve(null)),
  isHhpandaSwitchBusy: vi.fn(() => false),
}));
vi.mock("../utils/hhpandaPlaybackSwitch", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../utils/hhpandaPlaybackSwitch")>();
  return {
    ...actual,
    switchHhpandaPlayback: switchMock.switchHhpandaPlayback,
    isHhpandaSwitchBusy: switchMock.isHhpandaSwitchBusy,
  };
});

import {
  MENU_IDS,
  MENU_PREFIXES,
  buildContextMenuModel,
  buildHhpandaMenuSnapshot,
  hhpandaMenuQualityForPlayback,
  runMenuEntry,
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

function makeHhpandaTrack(
  sources: Array<{ sv: 1 | 2; postId: string; href: string }> = [
    { sv: 1, postId: "101", href: "https://hhpanda.st/watch/a/tap-1-sv1.html" },
    { sv: 2, postId: "202", href: "https://hhpanda.st/watch/a/tap-1-sv2.html" },
  ],
): Track {
  return {
    id: "hhpanda:show-a:tap-1",
    title: "Tập 1",
    artist: "Vietsub",
    streamUrl: "http://127.0.0.1:45678/stream/cap-1/hh/sid-1/entry.m3u8",
    source: "hhpanda",
    mimeType: "video/mp4",
    originalName: "Tập 1.mp4",
    hhpanda: { slug: "show-a", ep: "tap-1", sources },
  };
}

function makePlayback(
  overrides: Partial<HhpandaPlaybackSource> = {},
): HhpandaPlaybackSource {
  return {
    trackId: "hhpanda:show-a:tap-1",
    postId: "101",
    ep: "tap-1",
    sv: 1,
    quality: "1080",
    engine: "pro",
    qtype: "pro",
    url: "http://127.0.0.1:45678/stream/cap-1/hh/sid-1/entry.m3u8",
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

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
  mockBackend();
  playbackMock.getCurrentHhpandaPlayback.mockReturnValue(null);
  switchMock.isHhpandaSwitchBusy.mockReturnValue(false);
  switchMock.switchHhpandaPlayback.mockResolvedValue(null);
  usePlayerStore.setState({
    isPlaying: false,
    playMode: "normal",
    playbackQueue: [],
    originalQueue: [],
    currentTrack: null,
  });
});

function mockBackend(
  props: Record<string, unknown> = {},
  failing: string[] = [],
): void {
  tauriMocks.invoke.mockImplementation((command: string, args?: unknown) => {
    if (command === "mpv_get_property") {
      const prop = (args as { prop?: string } | undefined)?.prop ?? "";
      if (failing.includes(prop)) {
        return Promise.reject(new Error(`get ${prop} failed`));
      }
      return Promise.resolve(prop in props ? props[prop] : null);
    }
    return Promise.resolve(undefined);
  });
}

describe("hhpandaMenuQualityForPlayback", () => {
  it("maps explicit quality and qtype fallbacks to 1080 / 4k", () => {
    expect(hhpandaMenuQualityForPlayback(null)).toBe("4k");
    expect(
      hhpandaMenuQualityForPlayback(
        makePlayback({ quality: "4k", qtype: "pro" }),
      ),
    ).toBe("4k");
    expect(
      hhpandaMenuQualityForPlayback(
        makePlayback({ quality: "1080", qtype: "vip4kv2" }),
      ),
    ).toBe("1080");
    expect(
      hhpandaMenuQualityForPlayback(
        makePlayback({ quality: "auto", qtype: "pro" }),
      ),
    ).toBe("1080");
    expect(
      hhpandaMenuQualityForPlayback(
        makePlayback({ quality: "auto", qtype: "tiktik" }),
      ),
    ).toBe("1080");
    expect(
      hhpandaMenuQualityForPlayback(
        makePlayback({ quality: "auto", qtype: "vip4kv2" }),
      ),
    ).toBe("4k");
    expect(
      hhpandaMenuQualityForPlayback(
        makePlayback({ quality: "auto", qtype: "vip4k" }),
      ),
    ).toBe("4k");
  });
});

describe("buildHhpandaMenuSnapshot", () => {
  it("returns null for SieuTamPhim tracks even with leftover hhpanda metadata", () => {
    const stpTrack: Track = {
      id: "stp:show-a:1",
      title: "Tập 1",
      artist: "",
      streamUrl: "",
      source: "sieutamphim",
      stp: {
        slug: "show-a",
        ep: "1",
        servers: ["hx"],
        hasHx: true,
        hasKp: false,
      },
      hhpanda: makeHhpandaTrack().hhpanda,
    };
    expect(
      buildHhpandaMenuSnapshot({
        track: stpTrack,
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toBeNull();
  });

  it("returns null for non-HHPanda tracks or when the gate is off", () => {
    const driveTrack: Track = {
      id: "drive-1",
      title: "Song",
      artist: "Artist",
      streamUrl: "/drive-stream/drive-1",
    };
    expect(
      buildHhpandaMenuSnapshot({
        track: driveTrack,
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toBeNull();
    expect(
      buildHhpandaMenuSnapshot({
        track: makeHhpandaTrack(),
        gateEnabled: false,
        playback: null,
        busy: false,
      }),
    ).toBeNull();
    expect(
      buildHhpandaMenuSnapshot({
        track: null,
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toBeNull();
  });

  it("lists only sources present and defaults to the first source + 4K", () => {
    expect(
      buildHhpandaMenuSnapshot({
        track: makeHhpandaTrack([
          {
            sv: 2,
            postId: "202",
            href: "https://hhpanda.st/watch/a/tap-1-sv2.html",
          },
          {
            sv: 1,
            postId: "101",
            href: "https://hhpanda.st/watch/a/tap-1-sv1.html",
          },
        ]),
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toEqual({ sources: [1, 2], sv: 1, quality: "4k", busy: false });

    expect(
      buildHhpandaMenuSnapshot({
        track: makeHhpandaTrack([
          {
            sv: 1,
            postId: "101",
            href: "https://hhpanda.st/watch/a/tap-1-sv1.html",
          },
        ]),
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toEqual({ sources: [1], sv: 1, quality: "4k", busy: false });
  });

  it("reflects the stored show preference when there is no live playback", () => {
    setHhpandaPreference("show-a", { sv: 2, quality: "1080" });

    expect(
      buildHhpandaMenuSnapshot({
        track: makeHhpandaTrack(),
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toEqual({ sources: [1, 2], sv: 2, quality: "1080", busy: false });

    const onlySv1 = makeHhpandaTrack([
      {
        sv: 1,
        postId: "101",
        href: "https://hhpanda.st/watch/a/tap-1-sv1.html",
      },
    ]);
    expect(
      buildHhpandaMenuSnapshot({
        track: onlySv1,
        gateEnabled: true,
        playback: null,
        busy: false,
      }),
    ).toEqual({ sources: [1], sv: 1, quality: "1080", busy: false });
  });

  it("reflects the live playback session (sv + qtype-derived quality + busy)", () => {
    const track = makeHhpandaTrack();
    expect(
      buildHhpandaMenuSnapshot({
        track,
        gateEnabled: true,
        playback: makePlayback({ sv: 2, quality: "auto", qtype: "vip4kv2" }),
        busy: true,
      }),
    ).toEqual({ sources: [1, 2], sv: 2, quality: "4k", busy: true });

    // Playback state belonging to another track is ignored.
    expect(
      buildHhpandaMenuSnapshot({
        track: makeHhpandaTrack(),
        gateEnabled: true,
        playback: makePlayback({
          trackId: "hhpanda:other",
          sv: 2,
          quality: "4k",
        }),
        busy: false,
      }),
    ).toEqual({ sources: [1, 2], sv: 1, quality: "4k", busy: false });
  });
});

describe("buildContextMenuModel — HHPanda Nguồn phát section", () => {
  it("omits the section when the snapshot has no hhpanda state", () => {
    const entries = buildContextMenuModel("full", snapshot({ hhpanda: null }));
    expect(
      entries.some(
        (entry) => entry.kind === "item" && entry.id.startsWith("menu:hhpanda"),
      ),
    ).toBe(false);
  });

  it("shows audio + quality options with the current selection checked", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({
        hhpanda: { sources: [1, 2], sv: 1, quality: "1080", busy: false },
      }),
    );

    const source = item(entries, MENU_IDS.hhpandaSource);
    expect(source.label).toBe("Playback source");
    expect(source.enabled).toBe(true);

    expect(item(entries, MENU_IDS.hhpandaAudio).label).toBe("Audio");
    expect(item(entries, `${MENU_PREFIXES.hhpandaSv}1`).label).toBe("Vietsub");
    expect(item(entries, `${MENU_PREFIXES.hhpandaSv}2`).label).toBe(
      "Thuyết Minh",
    );
    expect(item(entries, `${MENU_PREFIXES.hhpandaSv}1`).checked).toBe(true);
    expect(item(entries, `${MENU_PREFIXES.hhpandaSv}2`).checked).toBe(false);

    expect(item(entries, MENU_IDS.hhpandaQuality).label).toBe("Quality");
    expect(item(entries, `${MENU_PREFIXES.hhpandaQuality}1080`).label).toBe(
      "1080p",
    );
    expect(item(entries, `${MENU_PREFIXES.hhpandaQuality}4k`).label).toBe("4K");
    expect(item(entries, `${MENU_PREFIXES.hhpandaQuality}1080`).checked).toBe(
      true,
    );
    expect(item(entries, `${MENU_PREFIXES.hhpandaQuality}4k`).checked).toBe(
      false,
    );

    const next = buildContextMenuModel(
      "full",
      snapshot({
        hhpanda: { sources: [1, 2], sv: 2, quality: "4k", busy: false },
      }),
    );
    expect(item(next, `${MENU_PREFIXES.hhpandaSv}2`).checked).toBe(true);
    expect(item(next, `${MENU_PREFIXES.hhpandaQuality}4k`).checked).toBe(true);
  });

  it("lists only sv options present on the track", () => {
    const onlySv1 = buildContextMenuModel(
      "full",
      snapshot({
        hhpanda: { sources: [1], sv: 1, quality: "1080", busy: false },
      }),
    );
    expect(() => item(onlySv1, `${MENU_PREFIXES.hhpandaSv}1`)).not.toThrow();
    expect(() => item(onlySv1, `${MENU_PREFIXES.hhpandaSv}2`)).toThrow();

    const onlySv2 = buildContextMenuModel(
      "full",
      snapshot({
        hhpanda: { sources: [2], sv: 2, quality: "1080", busy: false },
      }),
    );
    expect(() => item(onlySv2, `${MENU_PREFIXES.hhpandaSv}1`)).toThrow();
    expect(item(onlySv2, `${MENU_PREFIXES.hhpandaSv}2`).checked).toBe(true);
  });

  it("disables the section while a switch is busy", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({
        hhpanda: { sources: [1, 2], sv: 1, quality: "1080", busy: true },
      }),
    );
    expect(item(entries, MENU_IDS.hhpandaSource).enabled).toBe(false);
    expect(item(entries, `${MENU_PREFIXES.hhpandaSv}2`).enabled).toBe(false);
    expect(item(entries, `${MENU_PREFIXES.hhpandaQuality}4k`).enabled).toBe(
      false,
    );
  });

  it("has Vietnamese labels", async () => {
    await i18next.changeLanguage("vi");
    try {
      const entries = buildContextMenuModel(
        "full",
        snapshot({
          hhpanda: { sources: [1, 2], sv: 1, quality: "1080", busy: false },
        }),
      );
      expect(item(entries, MENU_IDS.hhpandaSource).label).toBe("Nguồn phát");
      expect(item(entries, MENU_IDS.hhpandaAudio).label).toBe("Âm thanh");
      expect(item(entries, MENU_IDS.hhpandaQuality).label).toBe("Chất lượng");
      expect(item(entries, `${MENU_PREFIXES.hhpandaSv}2`).label).toBe(
        "Thuyết Minh",
      );
    } finally {
      await i18next.changeLanguage("en");
    }
  });
});

describe("takeVideoMenuSnapshot — hhpanda state", () => {
  it("is null for a non-HHPanda current track", async () => {
    usePlayerStore.setState({
      currentTrack: {
        id: "drive-1",
        title: "Song",
        artist: "Artist",
        streamUrl: "/drive-stream/drive-1",
      },
    });
    const snap = await takeVideoMenuSnapshot(false);
    expect(snap.hhpanda).toBeNull();
  });

  it("is null when the gate is off even for an HHPanda track", async () => {
    setHhpandaGateEnabled(false);
    usePlayerStore.setState({ currentTrack: makeHhpandaTrack() });
    const snap = await takeVideoMenuSnapshot(false);
    expect(snap.hhpanda).toBeNull();
  });

  it("reflects gate ON + live playback + busy flag", async () => {
    usePlayerStore.setState({ currentTrack: makeHhpandaTrack() });
    playbackMock.getCurrentHhpandaPlayback.mockReturnValue(
      makePlayback({ sv: 2, quality: "auto", qtype: "vip4k" }),
    );
    switchMock.isHhpandaSwitchBusy.mockReturnValue(true);

    const snap = await takeVideoMenuSnapshot(false);

    expect(snap.hhpanda).toEqual({
      sources: [1, 2],
      sv: 2,
      quality: "4k",
      busy: true,
    });
  });
});

describe("runMenuEntry — HHPanda source/quality", () => {
  it("dispatches the chosen sv with the other axis left to the switch helper", async () => {
    const track = makeHhpandaTrack();
    usePlayerStore.setState({ currentTrack: track });
    const ctx = makeCtx();

    await runMenuEntry(`${MENU_PREFIXES.hhpandaSv}2`, ctx, snapshot());

    expect(switchMock.switchHhpandaPlayback).toHaveBeenCalledWith(track, {
      sv: 2,
    });
  });

  it("dispatches the chosen quality", async () => {
    const track = makeHhpandaTrack();
    usePlayerStore.setState({ currentTrack: track });
    const ctx = makeCtx();

    await runMenuEntry(`${MENU_PREFIXES.hhpandaQuality}4k`, ctx, snapshot());

    expect(switchMock.switchHhpandaPlayback).toHaveBeenCalledWith(track, {
      quality: "4k",
    });
  });

  it("rejects malformed values and missing current track", async () => {
    const ctx = makeCtx();
    await expect(
      runMenuEntry(`${MENU_PREFIXES.hhpandaSv}9`, ctx, snapshot()),
    ).rejects.toThrow(/HHPanda source/i);
    await expect(
      runMenuEntry(`${MENU_PREFIXES.hhpandaQuality}720`, ctx, snapshot()),
    ).rejects.toThrow(/HHPanda quality/i);
    usePlayerStore.setState({ currentTrack: makeHhpandaTrack() });
    await expect(
      runMenuEntry(`${MENU_PREFIXES.hhpandaSv}2`, ctx, snapshot()),
    ).resolves.toBeUndefined();
  });
});
