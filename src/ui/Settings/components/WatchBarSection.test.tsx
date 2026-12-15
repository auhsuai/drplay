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
 * Every control, in render order, as `[testId, visible label]`.
 *
 * The grids are TWO groups of one template, so a layout assertion has to cover
 * both: an item of the media grid and an item of the location grid must wear
 * the same Skip-segments cell box. Both grids use two columns, so the four
 * location items sit in two rows of two instead of one row with an empty third
 * column.
 */
const CELLS = [
  ["watch-bar-media-audio", AUDIO_LABEL],
  ["watch-bar-media-video", VIDEO_LABEL],
  ["watch-bar-location-recent-files", LOCATION_LABELS[0]],
  ["watch-bar-location-recently-added", LOCATION_LABELS[1]],
  ["watch-bar-location-my-drive", LOCATION_LABELS[2]],
  ["watch-bar-location-liked", LOCATION_LABELS[3]],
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

const SECTION = "watch-bar-section";
const TOGGLE = "watch-bar-section-toggle";
const CHEVRON = "watch-bar-section-chevron";
const PANEL = "watch-bar-section-panel";

/** Render with the section open: every old content assertion needs the panel. */
function renderOpen() {
  const result = render(<WatchBarSection />);
  const toggle = screen.getByTestId(TOGGLE);
  if (toggle.getAttribute("aria-expanded") === "false") {
    fireEvent.click(toggle);
  }
  return result;
}

describe("WatchBarSection — disclosure", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("starts collapsed like Skip segments: no grid, no switches, aria-expanded=false", () => {
    render(<WatchBarSection />);

    expect(screen.getByTestId(SECTION)).toBeTruthy();
    const toggle = screen.getByTestId(TOGGLE);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(PANEL);

    const panel = screen.getByTestId(PANEL);
    expect(panel.id).toBe(PANEL);
    expect(panel.textContent).toBe("");
    expect(panel.className).not.toContain("border-l-2");
    expect(panel.className).not.toContain("ml-9");

    expect(screen.queryByTestId("watch-bar-media-grid")).toBeNull();
    expect(screen.queryByTestId("watch-bar-location-grid")).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("opens six switches from the header toggle and closes them again", () => {
    render(<WatchBarSection />);

    const toggle = screen.getByTestId(TOGGLE);
    const panel = screen.getByTestId(PANEL);

    fireEvent.click(toggle);

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.className).toContain("ml-9");
    expect(panel.className).toContain("border-l-2");
    expect(screen.getByTestId("watch-bar-media-grid")).toBeTruthy();
    expect(screen.getByTestId("watch-bar-location-grid")).toBeTruthy();
    const all = screen.getAllByRole<HTMLInputElement>("checkbox");
    expect(all).toHaveLength(6);
    for (const input of all) {
      expect(input.checked).toBe(true);
    }

    fireEvent.click(toggle);

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.textContent).toBe("");
    expect(panel.className).not.toContain("border-l-2");
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("uses Skip's disclosure header button, chevron rotation and focus treatment", () => {
    render(<WatchBarSection />);

    const toggle = screen.getByTestId(TOGGLE);
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("type")).toBe("button");
    for (const token of [
      "flex-1",
      "items-center",
      "justify-between",
      "gap-4",
      "rounded-xl",
      "focus-visible:outline-none",
      "focus-visible:ring-2",
      "focus-visible:ring-brand-primary/40",
      "group",
      "min-w-0",
    ]) {
      expect(toggle.className).toContain(token);
    }

    const chevron = screen.getByTestId(CHEVRON);
    expect(chevron.getAttribute("aria-hidden")).toBe("true");
    for (const token of [
      "w-5",
      "h-5",
      "shrink-0",
      "p-0.5",
      "text-gray-400",
      "group-hover:text-brand-text",
      "transition-transform",
    ]) {
      expect(chevron.getAttribute("class") ?? "").toContain(token);
    }
    expect(chevron.getAttribute("class")).not.toContain("rotate-180");

    fireEvent.click(toggle);

    expect(screen.getByTestId(CHEVRON).getAttribute("class")).toContain(
      "rotate-180",
    );
  });

  it("keeps the open state local: opening does not write to localStorage", () => {
    render(<WatchBarSection />);

    fireEvent.click(screen.getByTestId(TOGGLE));

    expect(localStorage.length).toBe(0);
  });
});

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
    renderOpen();

    const all = [...MEDIA_LABELS, ...LOCATION_LABELS].map((label) =>
      checkbox(label),
    );
    expect(all).toHaveLength(6);
    for (const input of all) {
      expect(input.checked).toBe(true);
    }
  });

  it("groups the switches into a media group and a location group", () => {
    renderOpen();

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
    renderOpen();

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
    const { container } = renderOpen();

    expect(container.querySelectorAll(".w-3.h-3.rounded-full")).toHaveLength(0);
  });

  it("renders a Skip-style tree guide around both groups under a 48px icon tile", () => {
    renderOpen();

    const header = screen.getByTestId("watch-bar-header");
    const headerTile = header.querySelector(".w-12.h-12.rounded-xl");
    expect(headerTile).not.toBeNull();
    expect(headerTile?.className).toContain("bg-brand-primary/10");
    expect(header.querySelector("svg")?.getAttribute("aria-hidden")).toBe(
      "true",
    );

    const guide = screen.getByTestId(PANEL);
    for (const token of [
      "ml-9",
      "border-l-2",
      "border-gray-200",
      "dark:border-[#2f3036]",
      "pl-2",
      "flex",
      "flex-col",
    ]) {
      expect(guide.className).toContain(token);
    }

    const mediaGroup = screen.getByRole("group", {
      name: en.settings.watch_bar_media_group,
    });
    const locationGroup = screen.getByRole("group", {
      name: en.settings.watch_bar_location_group,
    });
    expect(guide.contains(mediaGroup)).toBe(true);
    expect(guide.contains(locationGroup)).toBe(true);
  });

  // The two grids follow Skip's current two-column layout (the skip-segment
  // category grid), so both the 2-item media group and the 4-item location group
  // use the same two columns and the same 620px max width.
  it("uses the skip-segments 2-column template for both grids", () => {
    renderOpen();

    const media = screen.getByTestId("watch-bar-media-grid");
    const location = screen.getByTestId("watch-bar-location-grid");

    // One rendered template, byte for byte: the media grid must not have a
    // layout of its own.
    expect(media.className).toBe(location.className);

    for (const grid of [media, location]) {
      const tokens = grid.className.split(/\s+/);
      expect(tokens).toContain("grid");
      expect(tokens).toContain("grid-cols-2");
      expect(tokens).toContain("gap-x-0");
      expect(tokens).toContain("max-w-[620px]");
      // Child items indent one step inside the sub-group label, matching Skip's
      // `CHILD_ROW_CLASS` `pl-8` so media and location tiles line up on one x.
      expect(tokens).toContain("pl-8");
      expect(tokens).not.toContain("grid-cols-3");
      expect(tokens).not.toContain("gap-3");
      expect(tokens).not.toContain("pl-24");
    }

    expect(
      within(media).getAllByRole("checkbox", { hidden: false }),
    ).toHaveLength(2);
    expect(within(location).getAllByRole("checkbox")).toHaveLength(4);
  });

  it("renders every switch as a Skip-style icon-tile item with no bordered box", () => {
    renderOpen();

    CELLS.forEach(([testId, label], index) => {
      const cell = screen.getByTestId(testId);
      expect(cell.tagName).toBe("LABEL");

      const tokens = cell.className.split(/\s+/);
      // Same cell box as a Skip category: flex row with the Skip breathing
      // room, and NO outer card border/background/radius around the toggle.
      for (const token of [
        "flex",
        "items-center",
        "gap-2",
        "min-w-0",
        "py-1.5",
        "pr-[18px]",
      ]) {
        expect(tokens).toContain(token);
      }
      expect(tokens).not.toContain("border");
      expect(tokens).not.toContain("rounded-xl");
      expect(tokens).not.toContain("bg-brand-primary/5");
      expect(tokens).not.toContain("px-3");

      // Same index-based column hairline as Skip's 2-column category grid.
      const expectsDivider = index % 2 !== 1;
      expect(tokens.includes("border-r")).toBe(expectsDivider);
      if (expectsDivider) {
        expect(tokens).toContain("mr-[18px]");
      }

      // The icon tile is the Skip child-row 48px tinted rounded tile.
      const tile = cell.querySelector(".w-12.h-12.rounded-xl");
      expect(tile).not.toBeNull();
      expect(tile?.className).toContain("bg-brand-primary/10");
      expect(tile?.className).toContain("shrink-0");
      const icon = tile?.querySelector("svg");
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
      expect(icon?.getAttribute("class") ?? "").toContain("w-6");
      expect(icon?.getAttribute("class") ?? "").toContain("h-6");

      const input = within(cell).getByRole<HTMLInputElement>("checkbox", {
        name: label,
      });
      expect(input.type).toBe("checkbox");
      expect(input.disabled).toBe(false);
      expect(input.tabIndex).toBe(0);

      // The whole item is a native label, so clicking anywhere toggles it.
      expect(cell.contains(input)).toBe(true);
    });
  });

  it("toggles an item when its surface itself is clicked", () => {
    renderOpen();

    const item = screen.getByTestId("watch-bar-location-liked");
    expect(checkbox(en.liked_songs.title).checked).toBe(true);

    fireEvent.click(item);

    expect(checkbox(en.liked_songs.title).checked).toBe(false);
    expect(localStorage.getItem(LIKED_KEY)).toBe("false");
  });

  it("gives every item a switch track and a clear on/off state", () => {
    renderOpen();

    for (const [testId] of CELLS) {
      const item = screen.getByTestId(testId);
      expect(item.getAttribute("data-state")).toBe("on");

      const track = item.querySelector<HTMLElement>(
        ".w-11.h-6.rounded-full[aria-hidden='true']",
      );
      expect(track).not.toBeNull();
      expect(track?.className).toContain("peer-checked:bg-brand-primary");
      expect(track?.className).toContain("peer-focus-visible:ring-2");
      expect(item.lastElementChild).toBe(track);
    }

    const audioItem = screen.getByTestId("watch-bar-media-audio");
    const tileBefore = audioItem.querySelector(
      ".w-12.h-12.rounded-xl",
    )?.className;
    const labelBefore = visibleLabel(
      "watch-bar-media-audio",
      AUDIO_LABEL,
    ).className;

    fireEvent.click(checkbox(AUDIO_LABEL));

    expect(audioItem.getAttribute("data-state")).toBe("off");
    // Like a Skip category whose action is Off, the tile and label keep their
    // treatment; only the switch track communicates the state.
    expect(audioItem.querySelector(".w-12.h-12.rounded-xl")?.className).toBe(
      tileBefore,
    );
    expect(visibleLabel("watch-bar-media-audio", AUDIO_LABEL).className).toBe(
      labelBefore,
    );
    // The item still carries no bordered box in either state.
    expect(audioItem.className.split(/\s+/)).not.toContain("border");
    // Toggling one item must not change the state of another.
    expect(
      screen.getByTestId("watch-bar-media-video").getAttribute("data-state"),
    ).toBe("on");
  });

  it("keeps the sub-group labels in the restored text colour", () => {
    renderOpen();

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
    renderOpen();

    fireEvent.click(checkbox(AUDIO_LABEL));

    expect(localStorage.getItem(AUDIO_KEY)).toBe("false");
    expect(checkbox(AUDIO_LABEL).checked).toBe(false);
    expect(checkbox(VIDEO_LABEL).checked).toBe(true);
    expect(localStorage.getItem(VIDEO_KEY)).toBeNull();
  });

  it("flips the Liked location switch off and back on", () => {
    renderOpen();

    fireEvent.click(checkbox(en.liked_songs.title));
    expect(localStorage.getItem(LIKED_KEY)).toBe("false");
    expect(checkbox(en.liked_songs.title).checked).toBe(false);

    fireEvent.click(checkbox(en.liked_songs.title));
    expect(localStorage.getItem(LIKED_KEY)).toBe("true");
    expect(checkbox(en.liked_songs.title).checked).toBe(true);
  });

  it("follows an external write to a location switch through the hook", () => {
    renderOpen();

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
