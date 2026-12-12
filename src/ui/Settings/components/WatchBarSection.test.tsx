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

/**
 * Every cell, in render order, as `[testId, visible label, column index]`.
 *
 * The index is the cell's position WITHIN ITS OWN GRID — that is what the
 * divider rule keys off — so the media group restarts at 0 for its own row.
 *
 * The grids are TWO groups of one template, so a layout assertion has to cover
 * both: a cell of the media grid and a cell of the location grid must be the
 * same box.
 */
const CELLS = [
  ["watch-bar-media-audio", AUDIO_LABEL, 0],
  ["watch-bar-media-video", VIDEO_LABEL, 1],
  ["watch-bar-location-recent-files", LOCATION_LABELS[0], 0],
  ["watch-bar-location-recently-added", LOCATION_LABELS[1], 1],
  ["watch-bar-location-my-drive", LOCATION_LABELS[2], 2],
  ["watch-bar-location-liked", LOCATION_LABELS[3], 3],
] as const;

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

    for (const [testId, label] of CELLS) {
      const element = visibleLabel(testId, label);
      expect(element.textContent).toBe(label);
      // The label keeps its natural width: it is neither truncated nor allowed
      // to grow, because the switch sits right next to it (not at the far edge).
      expect(element.className).not.toContain("truncate");
      expect(element.className).not.toContain("min-w-0");
      expect(element.className).not.toContain("flex-1");
      expect(element.className).toContain("whitespace-nowrap");
      // Slice dbb2a2d4 restored these text colours; the grid slice must not
      // touch them.
      expect(element.className).toContain("text-gray-900");
      expect(element.className).toContain("dark:text-gray-100");
    }
  });

  it("draws no status dots any more", () => {
    const { container } = render(<WatchBarSection />);

    expect(container.querySelectorAll(".w-3.h-3.rounded-full")).toHaveLength(0);
  });

  // Replaces the old "two even columns with no local max-width" test: the grid
  // is now the skip-segments 3-column template, so a 2-item group keeps the
  // same columns as the 4-item one instead of getting its own layout.
  it("uses the skip-segments 3-column template for both grids", () => {
    render(<WatchBarSection />);

    const media = screen.getByTestId("watch-bar-media-grid");
    const location = screen.getByTestId("watch-bar-location-grid");

    // One rendered template, byte for byte: the media grid must not have a
    // layout of its own.
    expect(media.className).toBe(location.className);

    for (const grid of [media, location]) {
      expect(grid.className).toContain("grid-cols-3");
      expect(grid.className).toContain("gap-x-0");
      expect(grid.className).toContain("max-w-[620px]");
      // `pl-3` aligns the first column with the sub-group label's `px-3`
      // (this section has no 48px tile, so Skip's `pl-24` would over-indent).
      expect(grid.className).toContain("pl-3");
      expect(grid.className).not.toContain("grid-cols-2");
      expect(grid.className).not.toContain("pl-24");
      expect(grid.className).not.toContain("gap-x-6");
    }

    // Media types is a 2-item group: items land in columns 1 and 2, the third
    // column stays empty but keeps its width.
    expect(
      within(media).getAllByRole("checkbox", { hidden: false }),
    ).toHaveLength(2);
    expect(within(location).getAllByRole("checkbox")).toHaveLength(4);
  });

  it("gives every cell the skip-segments cell box and its column hairline", () => {
    render(<WatchBarSection />);

    for (const [testId, , index] of CELLS) {
      const cell = screen.getByTestId(testId);
      // The Skip cell box: no `px-3`, no `justify-between` — the shared
      // Settings row is what used to push the switch to the far right.
      for (const token of ["min-w-0", "py-1.5", "pr-[18px]"]) {
        expect(cell.className).toContain(token);
      }
      expect(cell.className).not.toContain("px-3");
      expect(cell.className).not.toContain("justify-between");

      // The hairline is index-based on the LAST column of a 3-column row.
      const expectsDivider = index % 3 !== 2;
      expect(cell.className.includes("border-r")).toBe(expectsDivider);
      if (expectsDivider) {
        expect(cell.className).toContain("mr-[18px]");
      }
    }
  });

  it("puts each switch immediately after its label", () => {
    render(<WatchBarSection />);

    for (const [testId, label] of CELLS) {
      const labelSpan = visibleLabel(testId, label);
      const switchWrapper = labelSpan.nextElementSibling;
      expect(switchWrapper).not.toBeNull();
      // The next node is the switch itself, in the same cell — the layout
      // change is what removes the gap the old `justify-between` row left.
      expect(
        (switchWrapper as HTMLElement).querySelector("input[type='checkbox']"),
      ).not.toBeNull();
      expect(switchWrapper?.className).toContain("shrink-0");

      const cell = screen.getByTestId(testId);
      expect(cell.lastElementChild).toBe(switchWrapper);
    }
  });

  it("keeps the sub-group labels in the restored text colour", () => {
    render(<WatchBarSection />);

    for (const name of [
      en.settings.watch_bar_media_group,
      en.settings.watch_bar_location_group,
    ]) {
      const label = screen.getByText(name);
      expect(label.className).toContain("text-gray-900");
      expect(label.className).toContain("dark:text-gray-100");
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
