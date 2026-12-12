// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import viTranslation from "../../../locales/vi/translation.json";
import { setWatchBarLocationVisible } from "../../../utils/displaySettings";
import { WatchBarSection } from "./WatchBarSection";

// react-i18next has no initialized instance in the node test env, so resolve
// keys against the real en resources (same mock as SettingsTab.test.tsx:21-52).
vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, options?: Record<string, string | number> | string) => {
        const resolved =
          resolveKey(key) ?? (typeof options === "string" ? options : key);
        return resolved;
      },
    }),
  };
});

const AUDIO_KEY = "drplay_watch_bar_audio";
const VIDEO_KEY = "drplay_watch_bar_video";
const LIKED_KEY = "drplay_watch_bar_liked";

// The switches reuse the app's existing navigation labels instead of carrying
// a "Watched bar in ..." prefix that got cut off inside a grid cell.
const AUDIO_LABEL = en.player.media_info.audio;
const VIDEO_LABEL = en.player.media_info.video;
const LOCATION_LABELS = [
  en.home.recent_files,
  en.home.recently_added,
  en.drive.my_drive,
  en.liked_songs.title,
] as const;
const MEDIA_LABELS = [AUDIO_LABEL, VIDEO_LABEL] as const;

/** The visible label span of a cell, i.e. the one that is not `sr-only`. */
function visibleLabel(testId: string, label: string): HTMLElement {
  const matches = within(screen.getByTestId(testId)).getAllByText(label);
  const visible = matches.find(
    (element) => !element.className.includes("sr-only"),
  );
  if (visible === undefined) {
    throw new Error(`missing visible label "${label}" in ${testId}`);
  }
  return visible;
}

function checkbox(name: string): HTMLInputElement {
  return screen.getByRole<HTMLInputElement>("checkbox", { name });
}

describe("WatchBarSection", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("renders the Song card heading and its description", () => {
    render(<WatchBarSection />);

    expect(
      screen.getByRole("heading", { name: en.settings.song_card }),
    ).toBeTruthy();
    expect(screen.getByText(en.settings.song_card_desc)).toBeTruthy();
  });

  it("names the six switches with the short reused labels, all ON by default", () => {
    render(<WatchBarSection />);

    const all = [...MEDIA_LABELS, ...LOCATION_LABELS].map((label) =>
      checkbox(label),
    );
    expect(all).toHaveLength(6);
    for (const input of all) {
      expect(input.checked).toBe(true);
    }
  });

  it("groups the switches into a media group and a location group", () => {
    render(<WatchBarSection />);

    const media = screen.getByRole("group", {
      name: en.settings.watch_bar_media_group,
    });
    const location = screen.getByRole("group", {
      name: en.settings.watch_bar_location_group,
    });

    expect(within(media).getAllByRole("checkbox")).toHaveLength(2);
    expect(within(location).getAllByRole("checkbox")).toHaveLength(4);
  });

  it("shows every label in full, with no truncation class", () => {
    render(<WatchBarSection />);

    const cells = [
      ["watch-bar-media-audio", AUDIO_LABEL],
      ["watch-bar-media-video", VIDEO_LABEL],
      ["watch-bar-location-recent-files", LOCATION_LABELS[0]],
      ["watch-bar-location-recently-added", LOCATION_LABELS[1]],
      ["watch-bar-location-my-drive", LOCATION_LABELS[2]],
      ["watch-bar-location-liked", LOCATION_LABELS[3]],
    ] as const;

    for (const [testId, label] of cells) {
      const element = visibleLabel(testId, label);
      expect(element.textContent).toBe(label);
      expect(element.className).not.toContain("truncate");
      expect(element.className).not.toContain("min-w-0");
      expect(element.className).toContain("whitespace-nowrap");
    }
  });

  it("draws no status dots any more", () => {
    const { container } = render(<WatchBarSection />);

    expect(container.querySelectorAll(".w-3.h-3.rounded-full")).toHaveLength(0);
  });

  it("lays both grids out in two even columns with no local max-width", () => {
    render(<WatchBarSection />);

    for (const testId of ["watch-bar-media-grid", "watch-bar-location-grid"]) {
      const grid = screen.getByTestId(testId);
      expect(grid.className).toContain("grid-cols-2");
      expect(grid.className).not.toContain("grid-cols-3");
      expect(grid.className).not.toContain("max-w-[620px]");
    }
  });

  it("persists the audio switch without touching the video switch", () => {
    render(<WatchBarSection />);

    fireEvent.click(checkbox(AUDIO_LABEL));

    expect(localStorage.getItem(AUDIO_KEY)).toBe("false");
    expect(checkbox(AUDIO_LABEL).checked).toBe(false);
    expect(checkbox(VIDEO_LABEL).checked).toBe(true);
    expect(localStorage.getItem(VIDEO_KEY)).toBeNull();
  });

  it("flips the Liked location switch off and back on", () => {
    render(<WatchBarSection />);

    fireEvent.click(checkbox(en.liked_songs.title));
    expect(localStorage.getItem(LIKED_KEY)).toBe("false");
    expect(checkbox(en.liked_songs.title).checked).toBe(false);

    fireEvent.click(checkbox(en.liked_songs.title));
    expect(localStorage.getItem(LIKED_KEY)).toBe("true");
    expect(checkbox(en.liked_songs.title).checked).toBe(true);
  });

  it("follows an external write to a location switch through the hook", () => {
    render(<WatchBarSection />);

    act(() => {
      setWatchBarLocationVisible("myDrive", false);
    });

    expect(checkbox(en.drive.my_drive).checked).toBe(false);
  });
});

describe("WatchBarSection i18n", () => {
  const read = (locale: object, key: string): unknown =>
    key
      .split(".")
      .reduce<unknown>(
        (acc, part) =>
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[part]
            : undefined,
        locale,
      );

  it("ships both sub-group labels in English and Vietnamese", () => {
    expect(read(en, "settings.watch_bar_media_group")).toBe("Media types");
    expect(read(en, "settings.watch_bar_location_group")).toBe(
      "Display locations",
    );
    expect(read(viTranslation, "settings.watch_bar_media_group")).toBe(
      "Loại nội dung",
    );
    expect(read(viTranslation, "settings.watch_bar_location_group")).toBe(
      "Vị trí hiển thị",
    );
  });

  it("reuses existing keys for the six labels in both locales", () => {
    const keys = [
      "player.media_info.audio",
      "player.media_info.video",
      "home.recent_files",
      "home.recently_added",
      "drive.my_drive",
      "liked_songs.title",
    ] as const;

    for (const key of keys) {
      expect(typeof read(en, key)).toBe("string");
      expect(typeof read(viTranslation, key)).toBe("string");
      expect(read(en, key)).not.toBe("");
      expect(read(viTranslation, key)).not.toBe("");
    }
  });

  it("drops the six long watch-bar labels from both locales", () => {
    const removed = [
      "settings.watch_bar_audio",
      "settings.watch_bar_video",
      "settings.watch_bar_recent_files",
      "settings.watch_bar_recently_added",
      "settings.watch_bar_my_drive",
      "settings.watch_bar_liked",
    ] as const;

    for (const key of removed) {
      expect(read(en, key)).toBeUndefined();
      expect(read(viTranslation, key)).toBeUndefined();
    }
  });
});
