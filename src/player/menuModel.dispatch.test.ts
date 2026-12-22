// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18next from "i18next";
import en from "../locales/en/translation.json";
import viLocale from "../locales/vi/translation.json";
import {
  PLAYER_COMMAND_IDS,
  commandById,
  shortcutFor,
  type PlayerCommandContext,
} from "./commands";
import type { AudioController } from "../lib/AudioController";
import { cropRectFor } from "../lib/mpvControl";
import { usePlayerStore } from "../store/playerStore";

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

// The skip-segments row only forwards to the player-UI bus (same seam as
// media-info), so the bus is spied rather than the mpv facade.
const busMock = vi.hoisted(() => ({ emitPlayerUi: vi.fn() }));
vi.mock("./playerUiBus", () => ({
  emitPlayerUi: busMock.emitPlayerUi,
  onPlayerUi: () => () => undefined,
}));

const audioEngineMock = vi.hoisted(() => ({ isMuted: vi.fn(() => false) }));
vi.mock("../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioEngineMock },
}));

import {
  MENU_IDS,
  MENU_PREFIXES,
  buildContextMenuModel,
  runMenuEntry,
  takeVideoMenuSnapshot,
} from "./menuModel";
import { audioTrack, track, snapshot, item, ids } from "./menuModel.testUtils";

// ---------------------------------------------------------------------------
// i18n: the REAL i18next with the REAL en+vi locales — a missing key would
// leave the raw key in the label, which the assertions catch. vi is present so
// the localized track suffixes can be asserted; tests that need en switch back.
// ---------------------------------------------------------------------------
beforeAll(async () => {
  await i18next.init({
    lng: "en",
    resources: { en: { translation: en }, vi: { translation: viLocale } },
    interpolation: { escapeValue: false },
  });
});

// ---------------------------------------------------------------------------
// Backend mock: everything funnels through the real mpvControl facade into the
// mocked Tauri invoke, so facade calls and menu labels are verified end to end.
// ---------------------------------------------------------------------------
function mockBackend(
  props: Record<string, unknown>,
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

function lastCommand(): unknown[] {
  const calls = tauriMocks.invoke.mock.calls as unknown as Array<
    [string, { cmd?: unknown[] } | undefined]
  >;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i];
    if (call !== undefined && call[0] === "mpv_command") {
      return call[1]?.cmd ?? [];
    }
  }
  return [];
}

function makeCtx(): PlayerCommandContext & {
  _audio: {
    getCurrentTime: ReturnType<typeof vi.fn>;
    toggleMute: ReturnType<typeof vi.fn>;
    setAudioDevice: ReturnType<typeof vi.fn>;
  };
} {
  const audio = {
    getVolume: vi.fn(() => 0.5),
    setVolume: vi.fn(),
    toggleMute: vi.fn(() => true),
    isMuted: vi.fn(() => false),
    getCurrentTime: vi.fn(() => 100),
    getDuration: vi.fn(() => 240),
    seek: vi.fn(),
    pause: vi.fn(),
    setAudioDevice: vi.fn(() => Promise.resolve()),
  };
  return {
    audio: audio as unknown as AudioController,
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
    _audio: {
      getCurrentTime: audio.getCurrentTime,
      toggleMute: audio.toggleMute,
      setAudioDevice: audio.setAudioDevice,
    },
  };
}

beforeEach(() => {
  tauriMocks.invoke.mockReset();
  toastMock.showErrorToast.mockReset();
  toastMock.showSuccessToast.mockReset();
  dialogMock.open.mockReset();
  errorLogMock.captureError.mockReset();
  busMock.emitPlayerUi.mockReset();
  audioEngineMock.isMuted.mockReset();
  audioEngineMock.isMuted.mockReturnValue(false);
  mockBackend({});
  usePlayerStore.setState({
    isPlaying: false,
    playMode: "normal",
    playbackQueue: [],
    currentTrack: null,
  });
});

describe("takeVideoMenuSnapshot", () => {
  it("collects facade + store data in one pass", async () => {
    usePlayerStore.setState({
      isPlaying: true,
      playMode: "repeat-all",
      playbackQueue: [track("t1", "Song")],
      currentTrack: track("t1", "Song"),
    });
    mockBackend({
      "track-list": [
        audioTrack(1, { selected: true }),
        { ...audioTrack(2), type: "sub", selected: false },
      ],
      "audio-device-list": [{ name: "dev0", description: "Speakers" }],
      "audio-device": "dev0",
      "chapter-list": [{ title: "Intro", time: 0 }],
      chapter: 0,
      speed: 1.25,
      "video-aspect-override": 16 / 9,
      "video-crop": "",
      deinterlace: "auto",
      "sub-delay": 0.05,
      "audio-delay": -0.1,
      "ab-loop-a": 10,
      "ab-loop-b": "no",
      "sub-visibility": true,
      "secondary-sid": 3,
      width: 1920,
      height: 1080,
    });

    const snap = await takeVideoMenuSnapshot(true);

    expect(snap.isPaused).toBe(false);
    expect(snap.isFullscreen).toBe(true);
    expect(snap.isMuted).toBe(false);
    expect(snap.audioTrackId).toBe(1);
    expect(snap.subtitleTrackId).toBe(null);
    expect(snap.subtitleVisible).toBe(true);
    expect(snap.secondarySubtitleId).toBe(3);
    expect(snap.devices).toEqual([{ name: "dev0", description: "Speakers" }]);
    expect(snap.currentDevice).toBe("dev0");
    expect(snap.chapters).toEqual([{ title: "Intro", time: 0 }]);
    expect(snap.currentChapter).toBe(0);
    expect(snap.speed).toBe(1.25);
    expect(snap.aspect).toBeCloseTo(16 / 9);
    expect(snap.crop).toBe("");
    expect(snap.deinterlace).toBe("auto");
    expect(snap.subDelay).toBe(0.05);
    expect(snap.audioDelay).toBe(-0.1);
    expect(snap.abLoop).toEqual({ a: 10, b: null });
    expect(snap.queue).toEqual([track("t1", "Song")]);
    expect(snap.currentTrackId).toBe("t1");
    expect(snap.playMode).toBe("repeat-all");
    expect(snap.videoWidth).toBe(1920);
    expect(snap.videoHeight).toBe(1080);
  });

  it("a paused store flips isPaused; muted engine flips isMuted", async () => {
    audioEngineMock.isMuted.mockReturnValue(true);
    const snap = await takeVideoMenuSnapshot(false);

    expect(snap.isPaused).toBe(true);
    expect(snap.isMuted).toBe(true);
  });

  it("a failing getter degrades to its fallback and is logged once", async () => {
    mockBackend({}, ["speed", "track-list", "sub-visibility"]);

    const first = await takeVideoMenuSnapshot(false);
    const second = await takeVideoMenuSnapshot(false);

    expect(first.speed).toBe(1);
    expect(first.tracks).toEqual([]);
    expect(first.subtitleVisible).toBe(false);
    expect(second.speed).toBe(1);
    expect(errorLogMock.captureError).toHaveBeenCalledTimes(3);
  });
});

describe("runMenuEntry — command ids", () => {
  it("PLAYER_* ids run through the command registry", async () => {
    const ctx = makeCtx();

    await runMenuEntry(PLAYER_COMMAND_IDS.PLAYER_MUTE, ctx, snapshot());
    expect(ctx._audio.toggleMute).toHaveBeenCalledTimes(1);

    await runMenuEntry(PLAYER_COMMAND_IDS.PLAYER_MEDIA_INFO, ctx, snapshot());
    // media-info only emits on the UI bus — reachable without throwing.
  });

  it("menu aliases of commands reuse the exact command implementation", async () => {
    const ctx = makeCtx();

    await runMenuEntry(`${MENU_PREFIXES.subDelay}down`, ctx, snapshot());
    expect(lastCommand()).toEqual(["add", "sub-delay", "-0.05"]);

    await runMenuEntry(`${MENU_PREFIXES.audioDelay}down`, ctx, snapshot());
    expect(lastCommand()).toEqual(["add", "audio-delay", "-0.1"]);

    await runMenuEntry(`${MENU_PREFIXES.audioDelay}up`, ctx, snapshot());
    expect(lastCommand()).toEqual(["add", "audio-delay", "0.1"]);

    await runMenuEntry(`${MENU_PREFIXES.audioDelay}reset`, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "audio-delay", "0"]);
  });

  it("the three audio-delay commands are registered with the spec chords", async () => {
    expect(shortcutFor(PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_DOWN)).toBe(
      "Ctrl+Alt+Left",
    );
    expect(shortcutFor(PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_UP)).toBe(
      "Ctrl+Alt+Right",
    );
    expect(shortcutFor(PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_RESET)).toBe(
      "Ctrl+Alt+Down",
    );

    const ctx = makeCtx();
    await commandById(PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_DOWN).run(ctx);
    expect(lastCommand()).toEqual(["add", "audio-delay", "-0.1"]);
    await commandById(PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_UP).run(ctx);
    expect(lastCommand()).toEqual(["add", "audio-delay", "0.1"]);
    await commandById(PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_RESET).run(ctx);
    expect(lastCommand()).toEqual(["set_property", "audio-delay", "0"]);
  });
});

describe("runMenuEntry — track / device / chapter / speed / aspect / zoom / crop / deinterlace", () => {
  it("audio, video, sub and secondary track ids write aid / vid / sid / secondary-sid", async () => {
    const ctx = makeCtx();

    await runMenuEntry(`${MENU_PREFIXES.audio}5`, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "aid", "5"]);
    await runMenuEntry(`${MENU_PREFIXES.audio}no`, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "aid", "no"]);

    await runMenuEntry(`${MENU_PREFIXES.video}2`, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "vid", "2"]);

    await runMenuEntry(`${MENU_PREFIXES.sub}7`, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "sid", "7"]);
    await runMenuEntry(`${MENU_PREFIXES.sub}no`, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "sid", "no"]);

    await runMenuEntry(`${MENU_PREFIXES.secondary}3`, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "secondary-sid", "3"]);
    await runMenuEntry(`${MENU_PREFIXES.secondary}no`, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "secondary-sid", "no"]);
  });

  it("device names survive an encode/decode roundtrip and dispatch through the audio controller", async () => {
    const ctx = makeCtx();
    const name = 'Surround 5.1 "Test" → ✦';
    await runMenuEntry(
      `${MENU_PREFIXES.device}${encodeURIComponent(name)}`,
      ctx,
      snapshot(),
    );

    expect(ctx._audio.setAudioDevice).toHaveBeenCalledWith(name);
  });

  it("a malformed device name is rejected clearly", async () => {
    const ctx = makeCtx();
    await expect(
      runMenuEntry(`${MENU_PREFIXES.device}%E0%A4%A`, ctx, snapshot()),
    ).rejects.toThrow(/device/i);
  });

  it("chapters, speed, aspect, zoom, crop and deinterlace dispatch to the facade", async () => {
    const ctx = makeCtx();
    const s = snapshot({ videoWidth: 1920, videoHeight: 1080 });

    await runMenuEntry(`${MENU_PREFIXES.chapter}2`, ctx, s);
    expect(lastCommand()).toEqual(["set_property", "chapter", "2"]);

    await runMenuEntry(`${MENU_PREFIXES.speed}1.25`, ctx, s);
    expect(lastCommand()).toEqual(["set_property", "speed", "1.25"]);

    await runMenuEntry(`${MENU_PREFIXES.aspect}16/9`, ctx, s);
    expect(lastCommand()).toEqual([
      "set_property",
      "video-aspect-override",
      String(16 / 9),
    ]);
    await runMenuEntry(`${MENU_PREFIXES.aspect}-2`, ctx, s);
    expect(lastCommand()).toEqual([
      "set_property",
      "video-aspect-override",
      "-2",
    ]);

    await runMenuEntry(`${MENU_PREFIXES.zoom}in`, ctx, s);
    expect(lastCommand()).toEqual(["add", "video-zoom", "0.1"]);
    await runMenuEntry(`${MENU_PREFIXES.zoom}out`, ctx, s);
    expect(lastCommand()).toEqual(["add", "video-zoom", "-0.1"]);
    await runMenuEntry(`${MENU_PREFIXES.zoom}reset`, ctx, s);
    expect(lastCommand()).toEqual(["set_property", "video-pan-y", "0"]);

    await runMenuEntry(`${MENU_PREFIXES.crop}none`, ctx, s);
    expect(lastCommand()).toEqual(["set_property", "video-crop", ""]);
    await runMenuEntry(`${MENU_PREFIXES.crop}4/3`, ctx, s);
    expect(lastCommand()).toEqual([
      "set_property",
      "video-crop",
      cropRectFor(1920, 1080, 4 / 3),
    ]);

    await runMenuEntry(`${MENU_PREFIXES.deinterlace}auto`, ctx, s);
    expect(lastCommand()).toEqual(["set_property", "deinterlace", "auto"]);
  });

  it("crop without known dimensions fails with context instead of a guessed rect", async () => {
    const ctx = makeCtx();
    await expect(
      runMenuEntry(`${MENU_PREFIXES.crop}16/9`, ctx, snapshot()),
    ).rejects.toThrow(/crop/i);
  });
});

describe("runMenuEntry — ab loop / add subtitle / repeat / queue", () => {
  it("A / B pin the engine clock; clear wipes both points", async () => {
    const ctx = makeCtx();

    await runMenuEntry(MENU_IDS.setA, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "ab-loop-a", "100"]);
    await runMenuEntry(MENU_IDS.setB, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "ab-loop-b", "100"]);
    await runMenuEntry(MENU_IDS.clearAb, ctx, snapshot());
    expect(lastCommand()).toEqual(["set_property", "ab-loop-b", "no"]);

    const calls = tauriMocks.invoke.mock.calls as unknown as Array<
      [string, { cmd?: unknown[] } | undefined]
    >;
    const commands = calls
      .filter((call) => call[0] === "mpv_command")
      .map((call) => call[1]?.cmd);
    expect(commands).toContainEqual(["set_property", "ab-loop-a", "no"]);
  });

  it("add-subtitle opens the picker with subtitle filters, loads the file and toasts", async () => {
    const ctx = makeCtx();
    dialogMock.open.mockResolvedValue("C:\\subs\\movie.srt");

    await runMenuEntry(MENU_IDS.addSubtitle, ctx, snapshot());

    const openCalls = dialogMock.open.mock.calls as unknown as Array<
      [
        {
          multiple?: boolean;
          directory?: boolean;
          filters?: { extensions?: string[] }[];
        }?,
      ]
    >;
    const openArgs = openCalls[0]?.[0];
    expect(openArgs?.multiple).toBe(false);
    expect(openArgs?.directory).toBe(false);
    expect(openArgs?.filters?.[0]?.extensions).toEqual(
      expect.arrayContaining(["srt", "ass"]),
    );
    expect(lastCommand()).toEqual(["sub-add", "C:\\subs\\movie.srt", "select"]);
    expect(toastMock.showSuccessToast).toHaveBeenCalledTimes(1);
  });

  it("a cancelled picker is a silent no-op", async () => {
    const ctx = makeCtx();
    dialogMock.open.mockResolvedValue(null);

    await runMenuEntry(MENU_IDS.addSubtitle, ctx, snapshot());

    expect(
      (tauriMocks.invoke.mock.calls as unknown as Array<[string]>).filter(
        (call) => call[0] === "mpv_command",
      ),
    ).toHaveLength(0);
    expect(toastMock.showSuccessToast).not.toHaveBeenCalled();
  });

  it("repeat entries set the play mode via the context", async () => {
    const ctx = makeCtx();
    await runMenuEntry(`${MENU_PREFIXES.repeat}repeat-one`, ctx, snapshot());
    expect(ctx.setPlayMode).toHaveBeenCalledWith("repeat-one");

    await expect(
      runMenuEntry(`${MENU_PREFIXES.repeat}bogus`, ctx, snapshot()),
    ).rejects.toThrow(/repeat/i);
  });

  it("queue items select the track from the snapshot queue", async () => {
    const ctx = makeCtx();
    const a = track("a", "A");
    const b = track("b", "B");

    await runMenuEntry(
      `${MENU_PREFIXES.queue}b`,
      ctx,
      snapshot({ queue: [a, b] }),
    );

    expect(ctx.selectTrack).toHaveBeenCalledWith(b);
  });

  it("a queue item missing from the snapshot queue fails clearly", async () => {
    const ctx = makeCtx();
    await expect(
      runMenuEntry(`${MENU_PREFIXES.queue}ghost`, ctx, snapshot()),
    ).rejects.toThrow(/queue/i);
  });

  it("an unknown id is rejected loudly", async () => {
    const ctx = makeCtx();
    await expect(
      runMenuEntry("menu:does-not-exist", ctx, snapshot()),
    ).rejects.toThrow(/unknown menu entry/i);
  });
});

describe("skip segments menu entry", () => {
  it("the playback submenu carries the row right after the A-B loop group", () => {
    const entries = buildContextMenuModel("playback", snapshot());

    expect(item(entries, MENU_IDS.skipSegments).label).toBe(
      en.skip_segments.menu_open,
    );
    const order = ids(entries);
    expect(order.indexOf(MENU_IDS.skipSegments)).toBe(
      order.indexOf(MENU_IDS.clearAb) + 2,
    );
  });

  it("dispatches the playing track's FILE scope onto the player-UI bus", async () => {
    usePlayerStore.setState({
      currentTrack: track("playing-1", "Now Playing"),
    });

    await runMenuEntry(MENU_IDS.skipSegments, makeCtx(), snapshot());

    expect(busMock.emitPlayerUi).toHaveBeenCalledWith("skip-segments", {
      scope: { kind: "file", trackId: "playing-1" },
    });
  });

  it("is a logged no-op without a current track", async () => {
    usePlayerStore.setState({ currentTrack: null });

    await runMenuEntry(MENU_IDS.skipSegments, makeCtx(), snapshot());

    expect(busMock.emitPlayerUi).not.toHaveBeenCalled();
    expect(errorLogMock.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: "skip-segments-menu-without-current-track",
      }),
    );
  });
});
