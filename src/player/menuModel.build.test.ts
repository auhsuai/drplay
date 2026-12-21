// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18next from "i18next";
import en from "../locales/en/translation.json";
import viLocale from "../locales/vi/translation.json";
import { PLAYER_COMMAND_IDS, shortcutFor } from "./commands";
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

import { MENU_IDS, MENU_LABEL_MAX_LENGTH, MENU_PREFIXES, buildContextMenuModel, formatTrackLabel, queueMenuSlice } from "./menuModel";
import { audioTrack, track, snapshot, flatten, item, ids } from "./menuModel.testUtils";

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

describe("queueMenuSlice", () => {
  const queue = Array.from({ length: 100 }, (_, i) =>
    track(`t${String(i)}`, `Track ${String(i)}`),
  );

  it("queue at or below the limit is returned whole", () => {
    const short = queue.slice(0, 50);
    expect(queueMenuSlice(short, "t10")).toEqual({ start: 0, items: short });
    expect(queueMenuSlice(short, null)).toEqual({ start: 0, items: short });
  });

  it("a current track inside the first window keeps it", () => {
    const slice = queueMenuSlice(queue, "t10", 50);
    expect(slice.start).toBe(0);
    expect(slice.items).toHaveLength(50);
  });

  it("a deep current track slides the window around it", () => {
    const slice = queueMenuSlice(queue, "t60", 50);
    expect(slice.start).toBe(35);
    expect(slice.items).toHaveLength(50);
    expect(slice.items.find((t) => t.id === "t60")).toBeDefined();
    expect(slice.items[0]?.id).toBe("t35");
  });

  it("a current track near the end clamps the window to the queue end", () => {
    const slice = queueMenuSlice(queue, "t95", 50);
    expect(slice.start).toBe(50);
    expect(slice.items).toHaveLength(50);
    expect(slice.items.find((t) => t.id === "t95")).toBeDefined();
  });

  it("a current track outside the queue (or null) falls back to the first window", () => {
    expect(queueMenuSlice(queue, "missing", 50).start).toBe(0);
    expect(queueMenuSlice(queue, null, 50).start).toBe(0);
  });
});

describe("buildContextMenuModel — full menu skeleton", () => {
  it("has the exact top-level order of the spec", () => {
    const entries = buildContextMenuModel("full", snapshot());

    expect(ids(entries)).toEqual([
      PLAYER_COMMAND_IDS.PLAYER_PLAY_PAUSE,
      PLAYER_COMMAND_IDS.PLAYER_STOP,
      PLAYER_COMMAND_IDS.PLAYER_PREVIOUS,
      PLAYER_COMMAND_IDS.PLAYER_NEXT,
      "---",
      PLAYER_COMMAND_IDS.PLAYER_FULLSCREEN,
      MENU_IDS.pip,
      "---",
      MENU_IDS.fullAudio,
      MENU_IDS.fullVideo,
      MENU_IDS.fullSubtitle,
      MENU_IDS.fullPlayback,
      MENU_IDS.fullPlaylist,
      "---",
      PLAYER_COMMAND_IDS.PLAYER_MEDIA_INFO,
    ]);
  });

  it("dynamic pause/play label flips with isPaused and keeps the Space shortcut", () => {
    const playing = item(
      buildContextMenuModel("full", snapshot({ isPaused: false })),
      PLAYER_COMMAND_IDS.PLAYER_PLAY_PAUSE,
    );
    const paused = item(
      buildContextMenuModel("full", snapshot({ isPaused: true })),
      PLAYER_COMMAND_IDS.PLAYER_PLAY_PAUSE,
    );

    expect(playing.label).toBe(en.player.pause);
    expect(paused.label).toBe(en.player.play);
    expect(playing.shortcut).toBe(
      shortcutFor(PLAYER_COMMAND_IDS.PLAYER_PLAY_PAUSE),
    );
  });

  it("dynamic fullscreen label flips with isFullscreen", () => {
    const windowed = item(
      buildContextMenuModel("full", snapshot({ isFullscreen: false })),
      PLAYER_COMMAND_IDS.PLAYER_FULLSCREEN,
    );
    const full = item(
      buildContextMenuModel("full", snapshot({ isFullscreen: true })),
      PLAYER_COMMAND_IDS.PLAYER_FULLSCREEN,
    );

    expect(windowed.label).toBe(en.player.fullscreen);
    expect(full.label).toBe(en.player.exit_fullscreen);
    expect(windowed.shortcut).toBe("F");
  });

  it("media info keeps its command shortcut", () => {
    const entries = buildContextMenuModel("full", snapshot());
    expect(item(entries, PLAYER_COMMAND_IDS.PLAYER_MEDIA_INFO).shortcut).toBe(
      "I",
    );
  });

  it("carries no screenshot entry anywhere in the full menu (root nor submenus)", () => {
    // Take screenshot was removed from the menu; the Ctrl+S command stays
    // registered in commands.ts, only the menu row is gone.
    for (const section of [
      "full",
      "audio",
      "video",
      "subtitle",
      "playback",
      "playlist",
    ] as const) {
      const ids = flatten(buildContextMenuModel(section, snapshot())).map(
        (entry) => entry.id,
      );
      expect(ids).not.toContain(PLAYER_COMMAND_IDS.PLAYER_SNAPSHOT);
    }
  });
});

describe("buildContextMenuModel — audio section", () => {
  it("lists tracks with §24 labels, suffixes and checked state", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({
        tracks: [
          audioTrack(3, {
            title: "Commentary",
            lang: "en",
            forced: true,
            selected: true,
          }),
          audioTrack(4, { isDefault: true }),
        ],
        audioTrackId: 3,
      }),
    );
    const children = item(entries, MENU_IDS.audioTrack).children ?? [];

    expect(item(entries, MENU_IDS.audioTrack).label).toBe(
      en.player.menu.audio_track,
    );
    expect(item(children, `${MENU_PREFIXES.audio}3`).label).toBe(
      `Commentary — en${en.player.track.forced}`,
    );
    expect(item(children, `${MENU_PREFIXES.audio}3`).checked).toBe(true);
    expect(item(children, `${MENU_PREFIXES.audio}4`).label).toBe(
      `${i18next.t("player.menu.audio_track_n", { n: 2 })}${en.player.track.default}`,
    );
    expect(item(children, `${MENU_PREFIXES.audio}4`).checked).toBe(false);
  });

  it("track labels localize the forced/default suffixes per language", () => {
    // The suffixes come from the resource files, resolved per call — never a
    // module-level t(), which would be undefined before init().
    expect(
      formatTrackLabel(audioTrack(1, { title: "Eng", lang: "en" }), "x"),
    ).toBe("Eng — en");
    expect(
      formatTrackLabel(
        audioTrack(1, { title: "Eng", lang: "en", forced: true }),
        "x",
      ),
    ).toBe(`Eng — en${en.player.track.forced}`);
    expect(
      formatTrackLabel(
        audioTrack(1, { title: "Eng", lang: "en", isDefault: true }),
        "x",
      ),
    ).toBe(`Eng — en${en.player.track.default}`);
    expect(
      formatTrackLabel(
        audioTrack(1, {
          title: "Eng",
          lang: "en",
          forced: true,
          isDefault: true,
        }),
        "x",
      ),
    ).toBe(`Eng — en${en.player.track.forced}${en.player.track.default}`);
    // Empty title AND lang → the caller-supplied fallback base.
    expect(
      formatTrackLabel(
        audioTrack(1, { title: "", lang: "", forced: true, isDefault: true }),
        "Audio Track 2",
      ),
    ).toBe(`Audio Track 2${en.player.track.forced}${en.player.track.default}`);
  });

  it("track label suffixes follow changeLanguage('vi') and restore en", async () => {
    const forcedOnly = audioTrack(1, {
      title: "Eng",
      lang: "en",
      forced: true,
    });
    const defaultOnly = audioTrack(2, {
      title: "Eng",
      lang: "en",
      isDefault: true,
    });
    try {
      await i18next.changeLanguage("vi");
      expect(formatTrackLabel(forcedOnly, "x")).toBe(
        `Eng — en${viLocale.player.track.forced}`,
      );
      expect(formatTrackLabel(defaultOnly, "x")).toBe(
        `Eng — en${viLocale.player.track.default}`,
      );
      expect(viLocale.player.track.forced).toBe(" (bắt buộc)");
      expect(viLocale.player.track.default).toBe(" (mặc định)");
    } finally {
      await i18next.changeLanguage("en");
    }
    expect(formatTrackLabel(forcedOnly, "x")).toBe(
      `Eng — en${en.player.track.forced}`,
    );
  });

  it("track label truncation keeps the suffix inside the 60-char budget", () => {
    // Documents current behavior: base+suffix is truncated together, so the
    // suffix is clipped for long bases (it is NOT appended after the cut).
    const longTitle = "B".repeat(80);
    const both = audioTrack(1, {
      title: longTitle,
      lang: "en",
      forced: true,
      isDefault: true,
    });
    const label = formatTrackLabel(both, "x");

    expect(label.length).toBe(MENU_LABEL_MAX_LENGTH);
    expect(label.endsWith("…")).toBe(true);
    expect(label.startsWith("B".repeat(MENU_LABEL_MAX_LENGTH - 1))).toBe(true);
    // The suffix is inside the budget: a short label is untouched.
    expect(
      formatTrackLabel(audioTrack(1, { title: "Eng", forced: true }), "x"),
    ).toBe(`Eng${en.player.track.forced}`);
  });

  it("'no audio' is a real clickable choice, checked when no track is selected", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({ tracks: [audioTrack(1)], audioTrackId: null }),
    );
    const noEntry = item(entries, `${MENU_PREFIXES.audio}no`);

    expect(noEntry.enabled).toBe(true);
    expect(noEntry.checked).toBe(true);
    expect(noEntry.label).toBe(en.player.menu.no_audio);
  });

  it("the track parent disables when there are no audio tracks but keeps the child list", () => {
    const parent = item(
      buildContextMenuModel("full", snapshot()),
      MENU_IDS.audioTrack,
    );

    expect(parent.enabled).toBe(false);
    expect(parent.children).toHaveLength(1);
    const firstChild = parent.children?.[0];
    expect(firstChild?.kind === "item" ? firstChild.id : null).toBe(
      `${MENU_PREFIXES.audio}no`,
    );
  });

  it("audio devices use the description (name fallback) and check the current one", () => {
    const entries = buildContextMenuModel(
      "full",
      snapshot({
        devices: [
          { name: "dev-a", description: "" },
          { name: "dev-b", description: "Headphones" },
        ],
        currentDevice: "dev-b",
      }),
    );

    expect(item(entries, MENU_IDS.audioDevice).enabled).toBe(true);
    expect(item(entries, `${MENU_PREFIXES.device}dev-a`).label).toBe("dev-a");
    expect(item(entries, `${MENU_PREFIXES.device}dev-b`).label).toBe(
      "Headphones",
    );
    expect(item(entries, `${MENU_PREFIXES.device}dev-b`).checked).toBe(true);
  });

  it("the device parent disables when no devices are available", () => {
    expect(
      item(buildContextMenuModel("full", snapshot()), MENU_IDS.audioDevice)
        .enabled,
    ).toBe(false);
  });

  it("mute reflects the engine state; volume items carry their shortcuts", () => {
    const entries = buildContextMenuModel("full", snapshot({ isMuted: true }));
    expect(item(entries, PLAYER_COMMAND_IDS.PLAYER_MUTE).checked).toBe(true);
    expect(item(entries, PLAYER_COMMAND_IDS.PLAYER_VOLUME_UP).shortcut).toBe(
      "\u2191 / Ctrl+\u2191",
    );
    expect(item(entries, PLAYER_COMMAND_IDS.PLAYER_VOLUME_DOWN).shortcut).toBe(
      "\u2193 / Ctrl+\u2193",
    );
  });

  it("audio-delay children expose the three new shortcuts and menu ids", () => {
    const entries = buildContextMenuModel("full", snapshot());
    const children = item(entries, MENU_IDS.audioDelay).children ?? [];

    expect(item(children, `${MENU_PREFIXES.audioDelay}down`).shortcut).toBe(
      shortcutFor(PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_DOWN),
    );
    expect(item(children, `${MENU_PREFIXES.audioDelay}up`).shortcut).toBe(
      shortcutFor(PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_UP),
    );
    expect(item(children, `${MENU_PREFIXES.audioDelay}reset`).shortcut).toBe(
      shortcutFor(PLAYER_COMMAND_IDS.PLAYER_AUDIO_DELAY_RESET),
    );
  });
});
