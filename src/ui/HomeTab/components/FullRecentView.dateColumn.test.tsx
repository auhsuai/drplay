// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  act,
} from "@testing-library/react";
import { FullRecentView } from "./FullRecentView";
import { setDateColumnVisible } from "../../../utils/displaySettings";
import en from "../../../locales/en/translation.json";
import type { RecentItem } from "../recentView";

// The Date column is a per-view display preference (Settings → Library
// display). Recent Files and Recently Added are two INDEPENDENT positions,
// and an already-mounted view must follow a toggle immediately (the hook
// subscribes to the same-window custom event). The Date SORT control stays
// available when the column is hidden (it moves into the header's trailing
// actions track), so sorting by date never depends on the column being shown.

const RECENT_FILES_KEY = "drplay_show_date_recent_files";
const RECENTLY_ADDED_KEY = "drplay_show_date_recently_added";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the shipped
  // copy instead of hard-coded fallbacks.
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
      // Mirrors i18next for the call shapes this component uses: a string
      // second arg is a fallback, an object is interpolation options.
      t: (key: string, options?: Record<string, unknown> | string) => {
        let template = resolveKey(key);
        if (
          template === undefined &&
          typeof options === "object" &&
          typeof options.count === "number"
        ) {
          template = resolveKey(
            `${key}_${options.count === 1 ? "one" : "other"}`,
          );
        }
        if (template === undefined) {
          return typeof options === "string" ? options : key;
        }
        if (typeof options !== "object") {
          return template;
        }
        return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
          const value = options[name];
          return typeof value === "string" || typeof value === "number"
            ? String(value)
            : "";
        });
      },
    }),
  };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        size: 92,
        start: i * 92,
      })),
    getTotalSize: () => count * 92,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    containerRef: { current: document.createElement("div") },
  })),
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
}));

// The real SongCard drags in the metadata/effects chain that this slice does
// not touch. The stub surfaces exactly the contract under test: the
// showDateColumn prop the view hands each row (plus id/size/title for the
// sort-still-alive assertion).
vi.mock("../../MainContent/components/SongCard", () => ({
  SongCard: ({
    item,
    showDateColumn,
  }: {
    item: { id: string; title: string; size?: number };
    showDateColumn?: boolean;
  }) => (
    <div
      data-testid="song-card"
      data-item-id={item.id}
      data-size={item.size === undefined ? "" : String(item.size)}
      data-show-date-column={
        showDateColumn === undefined ? "undefined" : String(showDateColumn)
      }
    >
      {item.title}
    </div>
  ),
}));

function makeItem(id: string, title: string, over: Partial<RecentItem> = {}) {
  return { id, title, artist: "", streamUrl: "", ...over } as RecentItem;
}

const renderRecent = (
  recent: RecentItem[],
  title?: string,
): ReturnType<typeof render> =>
  render(
    <FullRecentView
      recent={recent}
      onBack={vi.fn()}
      onPlay={vi.fn()}
      token="tok"
      {...(title === undefined ? {} : { title })}
    />,
  );

const cardProps = (): (string | null)[] =>
  screen
    .getAllByTestId("song-card")
    .map((el) => el.getAttribute("data-show-date-column"));

const cardOrder = (): (string | null)[] =>
  screen
    .getAllByTestId("song-card")
    .map((el) => el.getAttribute("data-item-id"));

describe("FullRecentView date column visibility (per-view preference)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("default: Recent Files renders the Date column and rows get showDateColumn=true", () => {
    renderRecent([makeItem("t1", "Alpha"), makeItem("t2", "Bravo")]);

    expect(
      screen.getByRole("columnheader", { name: en.recent.col_last_played }),
    ).toBeTruthy();
    expect(cardProps()).toEqual(["true", "true"]);
    // The in-column sort button is the only date control while the column
    // shows (no duplicate button in the actions track).
    expect(
      screen.queryByRole("button", { name: en.drive.sort_by_date }),
    ).toBeNull();
  });

  it("recentFiles=false: no Date columnheader, rows get false, sort-by-date button appears", () => {
    localStorage.setItem(RECENT_FILES_KEY, "false");
    renderRecent([makeItem("t1", "Alpha")]);

    expect(
      screen.queryByRole("columnheader", { name: en.recent.col_last_played }),
    ).toBeNull();
    expect(cardProps()).toEqual(["false"]);
    expect(
      screen.getByRole("button", { name: en.drive.sort_by_date }),
    ).toBeTruthy();
  });

  it("the two recent positions are independent (recentlyAdded=false leaves Recent Files intact)", () => {
    localStorage.setItem(RECENTLY_ADDED_KEY, "false");
    renderRecent([makeItem("t1", "Alpha")]);

    expect(
      screen.getByRole("columnheader", { name: en.recent.col_last_played }),
    ).toBeTruthy();
    expect(cardProps()).toEqual(["true"]);
  });

  it("Recently Added (title prop) follows recentlyAdded, and ignores recentFiles", () => {
    localStorage.setItem(RECENTLY_ADDED_KEY, "false");
    const { unmount } = renderRecent(
      [makeItem("t1", "Alpha")],
      "Recently Added",
    );

    expect(
      screen.queryByRole("columnheader", { name: en.drive.col_date_modified }),
    ).toBeNull();
    expect(cardProps()).toEqual(["false"]);

    unmount();
    localStorage.clear();
    // recentlyAdded back on, recentFiles off → Recently Added still SHOWS its
    // own column (different position, different key).
    localStorage.setItem(RECENT_FILES_KEY, "false");
    renderRecent([makeItem("t1", "Alpha")], "Recently Added");

    expect(
      screen.getByRole("columnheader", { name: en.drive.col_date_modified }),
    ).toBeTruthy();
    expect(cardProps()).toEqual(["true"]);
  });

  it("reactive: toggling the setting on a mounted view hides the column in place", () => {
    renderRecent([makeItem("t1", "Alpha")]);
    expect(
      screen.getByRole("columnheader", { name: en.recent.col_last_played }),
    ).toBeTruthy();

    act(() => {
      setDateColumnVisible("recentFiles", false);
    });

    expect(
      screen.queryByRole("columnheader", { name: en.recent.col_last_played }),
    ).toBeNull();
    expect(cardProps()).toEqual(["false"]);

    act(() => {
      setDateColumnVisible("recentFiles", true);
    });
    expect(
      screen.getByRole("columnheader", { name: en.recent.col_last_played }),
    ).toBeTruthy();
  });

  it("sorting still works with the Date column hidden (Name / Size headers)", () => {
    localStorage.setItem(RECENT_FILES_KEY, "false");
    renderRecent([
      makeItem("b", "Bravo", { size: 10, viewDate: 200 }),
      makeItem("a", "Alpha", { size: 30, viewDate: 100 }),
      makeItem("c", "Charlie", { size: 20, viewDate: 300 }),
    ]);

    // Default sort is still Date desc → newest first, even with no column.
    expect(cardOrder()).toEqual(["c", "b", "a"]);

    fireEvent.click(screen.getByRole("button", { name: en.drive.col_name }));
    expect(cardOrder()).toEqual(["a", "b", "c"]);

    fireEvent.click(screen.getByRole("button", { name: en.drive.col_size }));
    expect(cardOrder()).toEqual(["a", "c", "b"]);

    // The date button toggles the hidden Date sort as well: active desc →
    // asc (oldest first).
    fireEvent.click(
      screen.getByRole("button", { name: en.drive.sort_by_date }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.drive.sort_by_date }),
    );
    expect(cardOrder()).toEqual(["a", "b", "c"]);
  });
});
