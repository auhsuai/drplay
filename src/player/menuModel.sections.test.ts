// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18next from "i18next";
import en from "../locales/en/translation.json";
import viLocale from "../locales/vi/translation.json";
import { PLAYER_COMMAND_IDS } from "./commands";
import { ASPECT_AUTO, type MpvTrack } from "../lib/mpvControl";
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

import { MENU_IDS, MENU_PREFIXES, buildContextMenuModel } from "./menuModel";
import { audioTrack, track, snapshot, flatten, item } from "./menuModel.testUtils";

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

describe("buildContextMenuModel — video section", () => {
  function videoTrack(id: number, overrides: Partial<MpvTrack> = {}): MpvTrack {
    return { ...audioTrack(id, overrides), type: "video" };
  }

  it("video tracks are checked; the parent disables with one or zero tracks", () => {
    const two = buildContextMenuModel(
      "full",
      snapshot({ tracks: [videoTrack(1, { selected: true }), videoTrack(2)] }),
    );
    expect(item(two, MENU_IDS.videoTrack).enabled).toBe(true);
    expect(item(two, `${MENU_PREFIXES.video}1`).checked).toBe(true);
    expect(item(two, `${MENU_PREFIXES.video}2`).checked).toBe(false);

    const one = buildContextMenuModel(
      "full",
      snapshot({ tracks: [videoTrack(1, { selected: true })] }),
    );
    expect(item(one, MENU_IDS.videoTrack).enabled).toBe(false);
  });

  it("aspect presets check the current value with tolerance", () => {
    const entries = buildContextMenuModel("full", snapshot({ aspect: 16 / 9 }));
    expect(item(entries, `${MENU_PREFIXES.aspect}16/9`).checked).toBe(true);
    expect(item(entries, `${MENU_PREFIXES.aspect}-2`).checked).toBe(false);

    const auto = buildContextMenuModel(
      "full",
      snapshot({ aspect: ASPECT_AUTO }),
    );
    expect(item(auto, `${MENU_PREFIXES.aspect}-2`).label).toBe(
      en.player.menu.aspect_auto,
    );
    expect(item(auto, `${MENU_PREFIXES.aspect}-2`).checked).toBe(true);
  });

  it("zoom children mirror the command shortcuts", () => {
    const entries = buildContextMenuModel("full", snapshot());
    expect(item(entries, `${MENU_PREFIXES.zoom}reset`).shortcut).toBe("Ctrl+0");
    expect(item(entries, `${MENU_PREFIXES.zoom}in`).shortcut).toBe("Ctrl+=");
    expect(item(entries, `${MENU_PREFIXES.zoom}out`).shortcut).toBe("Ctrl+-");
  });

  it("crop items compute the rect from the video dimensions", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({
        videoWidth: 1920,
        videoHeight: 1080,
        crop: "1440x1080+240+0",
      }),
    );

    expect(item(entries, `${MENU_PREFIXES.crop}4/3`).checked).toBe(true);
    expect(item(entries, `${MENU_PREFIXES.crop}16/9`).checked).toBe(false);
    expect(item(entries, `${MENU_PREFIXES.crop}none`).checked).toBe(false);
    expect(item(entries, MENU_IDS.crop).enabled).toBe(true);
  });

  it("the crop parent disables without known dimensions and 'none' checks an empty crop", () => {
    const disabled = buildContextMenuModel(
      "full",
      snapshot({ videoWidth: null, videoHeight: null }),
    );
    expect(item(disabled, MENU_IDS.crop).enabled).toBe(false);

    const none = buildContextMenuModel(
      "full",
      snapshot({ videoWidth: 1920, videoHeight: 1080, crop: "" }),
    );
    expect(item(none, `${MENU_PREFIXES.crop}none`).checked).toBe(true);
  });

  it("deinterlace children check the current mode; the parent shows D", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({ deinterlace: "auto" }),
    );
    expect(item(entries, `${MENU_PREFIXES.deinterlace}auto`).checked).toBe(
      true,
    );
    expect(item(entries, `${MENU_PREFIXES.deinterlace}no`).label).toBe(
      en.player.menu.deinterlace_off,
    );
    expect(item(entries, MENU_IDS.deinterlace).shortcut).toBe("D");
  });

  it("fullscreen / fit live inside the video section too, and no snapshot row remains", () => {
    const entries = buildContextMenuModel(
      "video",
      snapshot({ isFullscreen: true }),
    );
    expect(item(entries, PLAYER_COMMAND_IDS.PLAYER_FULLSCREEN).label).toBe(
      en.player.exit_fullscreen,
    );
    expect(item(entries, PLAYER_COMMAND_IDS.PLAYER_FIT_WINDOW).shortcut).toBe(
      "Ctrl+0",
    );
    expect(flatten(entries).map((entry) => entry.id)).not.toContain(
      PLAYER_COMMAND_IDS.PLAYER_SNAPSHOT,
    );
  });
});

describe("buildContextMenuModel — subtitle section", () => {
  function subTrack(id: number, overrides: Partial<MpvTrack> = {}): MpvTrack {
    return { ...audioTrack(id, overrides), type: "sub" };
  }

  it("track parent carries V, disables without tracks, but Add Subtitle stays enabled", () => {
    const entries = buildContextMenuModel("full", snapshot());
    expect(item(entries, MENU_IDS.subtitleTrack).shortcut).toBe("V");
    expect(item(entries, MENU_IDS.subtitleTrack).enabled).toBe(false);
    expect(item(entries, MENU_IDS.addSubtitle).enabled).toBe(true);
  });

  it("subtitle tracks are listed and checked; 'no subtitle' is clickable (disable is a real choice)", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({
        tracks: [subTrack(7, { title: "English", lang: "en", selected: true })],
        subtitleTrackId: 7,
        subtitleVisible: true,
      }),
    );
    const children = item(entries, MENU_IDS.subtitleTrack).children ?? [];

    expect(item(children, `${MENU_PREFIXES.sub}7`).label).toBe("English — en");
    expect(item(children, `${MENU_PREFIXES.sub}7`).checked).toBe(true);
    expect(item(children, `${MENU_PREFIXES.sub}no`).enabled).toBe(true);
    expect(item(children, `${MENU_PREFIXES.sub}no`).checked).toBe(false);
    expect(
      item(entries, PLAYER_COMMAND_IDS.PLAYER_SUBTITLE_VISIBLE).checked,
    ).toBe(true);
  });

  it("secondary subtitle checks the current id and enables with sub tracks", () => {
    const disabled = buildContextMenuModel("full", snapshot());
    expect(item(disabled, MENU_IDS.secondarySubtitle).enabled).toBe(false);

    const entries = buildContextMenuModel(
      "full",
      snapshot({ tracks: [subTrack(7)], secondarySubtitleId: null }),
    );
    expect(item(entries, MENU_IDS.secondarySubtitle).enabled).toBe(true);
    expect(item(entries, `${MENU_PREFIXES.secondary}no`).enabled).toBe(true);
    expect(item(entries, `${MENU_PREFIXES.secondary}no`).checked).toBe(true);
    expect(item(entries, `${MENU_PREFIXES.secondary}7`).checked).toBe(false);
  });

  it("sub-delay children expose G / H / Shift+H", () => {
    const entries = buildContextMenuModel("full", snapshot());
    expect(item(entries, `${MENU_PREFIXES.subDelay}down`).shortcut).toBe("G");
    expect(item(entries, `${MENU_PREFIXES.subDelay}up`).shortcut).toBe("H");
    expect(item(entries, `${MENU_PREFIXES.subDelay}reset`).shortcut).toBe(
      "Shift+H",
    );
  });
});

describe("buildContextMenuModel — playback section", () => {
  it("speed presets check the current value with tolerance", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({ speed: 1.2500001 }),
    );
    expect(item(entries, `${MENU_PREFIXES.speed}1.25`).checked).toBe(true);
    expect(item(entries, `${MENU_PREFIXES.speed}1`).checked).toBe(false);
    expect(item(entries, `${MENU_PREFIXES.speed}1.25`).label).toBe("1.25x");
  });

  it("chapters are listed with fallback labels and check the current index", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({
        chapters: [
          { title: "Intro", time: 0 },
          { title: null, time: 60 },
        ],
        currentChapter: 1,
      }),
    );
    const children = item(entries, MENU_IDS.chapters).children ?? [];

    expect(item(children, `${MENU_PREFIXES.chapter}0`).label).toBe("Intro");
    expect(item(children, `${MENU_PREFIXES.chapter}1`).label).toBe(
      i18next.t("player.menu.chapter_n", { n: 2 }),
    );
    expect(item(children, `${MENU_PREFIXES.chapter}1`).checked).toBe(true);
    expect(item(entries, MENU_IDS.chapters).enabled).toBe(true);
  });

  it("the chapters parent disables without chapters", () => {
    expect(
      item(buildContextMenuModel("full", snapshot()), MENU_IDS.chapters)
        .enabled,
    ).toBe(false);
  });

  it("A-B loop entries reflect the loop points", () => {
    const empty = buildContextMenuModel("full", snapshot());
    expect(item(empty, MENU_IDS.setA).checked).toBe(false);
    expect(item(empty, MENU_IDS.clearAb).enabled).toBe(false);

    const looped = buildContextMenuModel(
      "full",
      snapshot({ abLoop: { a: 10, b: null } }),
    );
    expect(item(looped, MENU_IDS.setA).checked).toBe(true);
    expect(item(looped, MENU_IDS.setB).checked).toBe(false);
    expect(item(looped, MENU_IDS.clearAb).enabled).toBe(true);
  });
});

describe("buildContextMenuModel — playlist section", () => {
  it("queue items get numbered labels, truncation and the current marker", () => {
    const queue = [track("a", "First"), track("b", "Second")];
    const entries = buildContextMenuModel(
      "playlist",
      snapshot({ queue, currentTrackId: "b", playMode: "shuffle" }),
    );

    expect(item(entries, `${MENU_PREFIXES.queue}a`).label).toBe("1. First");
    expect(item(entries, `${MENU_PREFIXES.queue}b`).label).toBe("2. Second");
    expect(item(entries, `${MENU_PREFIXES.queue}b`).checked).toBe(true);
    expect(item(entries, PLAYER_COMMAND_IDS.PLAYER_SHUFFLE).checked).toBe(true);
    expect(item(entries, PLAYER_COMMAND_IDS.PLAYER_QUEUE_TOGGLE).shortcut).toBe(
      "F8",
    );
  });

  it("a long queue title is truncated to the label budget", () => {
    const long = track("a", "T".repeat(100));
    const entries = buildContextMenuModel(
      "playlist",
      snapshot({ queue: [long] }),
    );
    const label = item(entries, `${MENU_PREFIXES.queue}a`).label;

    expect(label.length).toBeLessThanOrEqual(60);
    expect(label.endsWith("…")).toBe(true);
  });

  it("each queue row carries its episode number as a right-aligned detail", () => {
    // A queue of one series is unusable without it: every label is the same
    // truncated "[AEQG][1080p] Dragon B…".
    const queue = [
      { ...track("a", "[AEQG][1080p] Dragon Ball Z - 038 [1080P].mkv") },
      { ...track("b", "[AEQG][1080p] Dragon Ball Z - 039v2 [1080P].mkv") },
      { ...track("c", "[AEQG][1080p] Movie [1080P].mkv") },
    ];
    const entries = buildContextMenuModel("playlist", snapshot({ queue }));

    expect(item(entries, `${MENU_PREFIXES.queue}a`).detail).toBe("038");
    expect(item(entries, `${MENU_PREFIXES.queue}b`).detail).toBe("039");
    // No number in the name -> no badge, not a guessed one.
    expect(item(entries, `${MENU_PREFIXES.queue}c`).detail).toBeUndefined();
  });

  it("reads the episode from originalName when the title was rewritten", () => {
    const entries = buildContextMenuModel(
      "playlist",
      snapshot({
        queue: [
          {
            ...track("a", "Episode 12"),
            originalName: "[SubsPlease] Show Name - 12 [1080p].mkv",
          },
        ],
      }),
    );

    expect(item(entries, `${MENU_PREFIXES.queue}a`).detail).toBe("12");
  });

  it("never badges an audio file — a bare number there is a track count", () => {
    const entries = buildContextMenuModel(
      "playlist",
      snapshot({ queue: [track("a", "Album - 10 Tracks.mp3")] }),
    );

    expect(item(entries, `${MENU_PREFIXES.queue}a`).detail).toBeUndefined();
  });

  it("leaves detail off every entry that is not a queue row", () => {
    const entries = buildContextMenuModel("full", snapshot());

    for (const entry of flatten(entries)) {
      if (entry.id.startsWith(MENU_PREFIXES.queue)) continue;
      expect(entry.detail).toBeUndefined();
    }
  });

  it("repeat children check the active play mode", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({ playMode: "repeat-one" }),
    );
    expect(item(entries, `${MENU_PREFIXES.repeat}repeat-one`).checked).toBe(
      true,
    );
    expect(item(entries, `${MENU_PREFIXES.repeat}repeat-one`).label).toBe(
      en.player.menu.repeat_track,
    );
    expect(item(entries, `${MENU_PREFIXES.repeat}normal`).checked).toBe(false);
    expect(item(entries, `${MENU_PREFIXES.repeat}repeat-all`).label).toBe(
      en.player.menu.repeat_queue,
    );
  });
});

describe("buildContextMenuModel — sections expose the submenu children", () => {
  it("every non-full section equals the children of its submenu in the full menu", () => {
    const s = snapshot({
      tracks: [
        audioTrack(1),
        { ...audioTrack(2), type: "video" },
        { ...audioTrack(3), type: "sub" },
      ],
      devices: [{ name: "d", description: "D" }],
      chapters: [{ title: "c", time: 0 }],
      queue: [track("a", "A")],
      videoWidth: 1920,
      videoHeight: 1080,
    });
    const full = buildContextMenuModel("full", s);

    expect(buildContextMenuModel("audio", s)).toEqual(
      item(full, MENU_IDS.fullAudio).children,
    );
    expect(buildContextMenuModel("video", s)).toEqual(
      item(full, MENU_IDS.fullVideo).children,
    );
    expect(buildContextMenuModel("subtitle", s)).toEqual(
      item(full, MENU_IDS.fullSubtitle).children,
    );
    expect(buildContextMenuModel("playback", s)).toEqual(
      item(full, MENU_IDS.fullPlayback).children,
    );
    expect(buildContextMenuModel("playlist", s)).toEqual(
      item(full, MENU_IDS.fullPlaylist).children,
    );
  });
});
