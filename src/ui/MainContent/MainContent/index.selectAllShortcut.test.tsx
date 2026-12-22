// @vitest-environment jsdom
import "fake-indexeddb/auto";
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
import type { ReactNode } from "react";
import en from "../../../locales/en/translation.json";
import { MainContent } from "./index";
import { db, type DriveFile } from "../../../db/db";
import { useDriveStore } from "../../../store/driveStore";
import { useAuthStore } from "../../../store/authStore";
import { resetSearchWorkerState } from "../../../search/search.worker";
import {
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../../../utils/driveConstants";

// Ctrl/Cmd+A on the REAL My Drive stack (real useDriveExplorer, real
// VirtualizedSongList/SongCard): selects the whole current result set (not the
// 50-row page slice), is idempotent, follows search hits/sort, and stands down
// for text-entry focus, the docked queue pane and stacked overlays.

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(null),
  isTauri: () => false,
}));

// jsdom has no layout: render every row so the rows are the subject here.
const scrollToIndexSpy = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(
    ({
      count,
      getItemKey,
    }: {
      count: number;
      getItemKey?: (index: number) => string | number;
    }) => ({
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({
          index,
          key: getItemKey ? getItemKey(index) : index,
          start: index * 92,
          size: 92,
        })),
      getTotalSize: () => count * 92,
      measureElement: vi.fn(),
      scrollToIndex: scrollToIndexSpy,
      scrollToOffset: vi.fn(),
      containerRef: { current: document.createElement("div") },
      isScrolling: false,
      scrollOffset: null,
      takeSnapshot: () => [],
    }),
  ),
}));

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
      t: (key: string, optionsOrFallback?: unknown): string => {
        const resolved = resolveKey(key);
        const fallback =
          typeof optionsOrFallback === "string" ? optionsOrFallback : undefined;
        const raw = resolved ?? fallback ?? key;
        if (typeof optionsOrFallback !== "object" || optionsOrFallback === null)
          return raw;
        const options = optionsOrFallback as Record<string, unknown>;
        return raw.replace(
          /\{\{(\w+)\}\}/g,
          (_match: string, name: string): string => {
            const value = options[name];
            return typeof value === "string" || typeof value === "number"
              ? String(value)
              : "";
          },
        );
      },
    }),
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

vi.mock("../../../hooks/useDriveOnDemandFetch", () => ({
  useDriveOnDemandFetch: vi.fn(),
}));

vi.mock("../hooks/useSongCardMetadata", () => ({
  useSongCardMetadata: () => ({
    meta: {
      title: "",
      artist: null,
      duration: 0,
      durationEstimated: false,
      loaded: false,
    },
    coverUrl: null,
    clearCover: vi.fn(),
    retry: vi.fn(),
  }),
}));

const ROOT_ID = "root";

function makeFile(id: string, name: string, parentId = ROOT_ID): DriveFile {
  return {
    id,
    name,
    mimeType: "audio/mpeg",
    parentId,
    trashed: false,
    isFolder: false,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: "default",
  };
}

async function seedSix(): Promise<void> {
  const letters = ["a", "b", "c", "d", "e", "f"] as const;
  await db.files.bulkPut(
    letters.map((letter) =>
      makeFile(`id-${letter}`, `${letter.toUpperCase()}-track.mp3`),
    ),
  );
}

async function seedMany(
  count: number,
  prefix: string,
  startIndex = 0,
): Promise<void> {
  const rows = Array.from({ length: count }, (_, i) => {
    const n = startIndex + i;
    const padded = String(n).padStart(3, "0");
    return makeFile(`${prefix}-id-${padded}`, `${prefix}-${padded}.mp3`);
  });
  await db.files.bulkPut(rows);
}

const baseProps = {
  activeTab: "My Drive" as const,
  onPlay: vi.fn(),
  isLoading: false,
  onOpenFolder: vi.fn(),
  onBack: vi.fn(),
  hasHistory: false,
  folderHistory: [] as { id: string; name: string }[],
  currentFolderName: "My Drive",
  onBreadcrumbClick: vi.fn(),
  token: null,
  currentFolderId: ROOT_ID,
  onRefresh: vi.fn(),
  currentTrack: null,
};

function rowAt(index: number): HTMLElement {
  const row = screen.getAllByRole("row")[index];
  if (!row) throw new Error(`missing row ${String(index)}`);
  return row;
}

/** The card itself (role=button div) inside a row — not the ⋯ trigger. */
function cardAt(index: number): HTMLElement {
  const [card] = within(rowAt(index)).getAllByRole("button");
  if (!card) throw new Error(`missing card in row ${String(index)}`);
  return card;
}

const selectedFlags = (): boolean[] =>
  screen
    .getAllByRole("row")
    .map((row) => row.getAttribute("aria-selected") === "true");

const allTrue = (count: number): boolean[] =>
  Array.from({ length: count }, () => true);

function pressCtrlA(target: Element | Window = window): boolean {
  const notCancelled = fireEvent.keyDown(target, { key: "a", ctrlKey: true });
  return !notCancelled;
}

const selectedText = (count: number): string =>
  en.drive.items_selected.replace("{{count}}", String(count));

async function renderWithRows(
  expectedRows: number,
  overrides: Record<string, unknown> = {},
  extra?: ReactNode,
): Promise<void> {
  render(
    <>
      <MainContent {...baseProps} {...overrides} />
      {extra}
    </>,
  );
  await waitFor(() => {
    expect(screen.getAllByRole("row")).toHaveLength(expectedRows);
  });
}

describe("MainContent Ctrl+A select-all (real explorer)", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    scrollToIndexSpy.mockClear();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_ID, name: "My Drive" }],
        listingError: false,
      });
      useAuthStore.setState({ userProfile: null });
    });
  });

  afterEach(async () => {
    cleanup();
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ userProfile: null });
    });
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });

  it("selects all items in the listing including beyond the 50-row page, enters selection mode, and second press is idempotent", async () => {
    await seedMany(60, "track");
    await renderWithRows(50);

    expect(pressCtrlA()).toBe(true);

    expect(selectedFlags()).toEqual(allTrue(50));
    expect(screen.getByText(selectedText(60))).not.toBeNull();
    expect(screen.getByRole("grid").getAttribute("aria-multiselectable")).toBe(
      "true",
    );

    expect(pressCtrlA()).toBe(true);

    expect(selectedFlags()).toEqual(allTrue(50));
    expect(screen.getByText(selectedText(60))).not.toBeNull();
  });

  it("re-selects a deselected item; Shift ranges start at the first row; Ctrl+click moves the anchor", async () => {
    await seedSix();
    await renderWithRows(6);

    expect(pressCtrlA()).toBe(true);
    expect(selectedFlags()).toEqual(allTrue(6));

    fireEvent.click(cardAt(2), { ctrlKey: true });
    expect(selectedFlags()).toEqual([true, true, false, true, true, true]);
    expect(screen.getByText(selectedText(5))).not.toBeNull();

    expect(pressCtrlA()).toBe(true);
    expect(selectedFlags()).toEqual(allTrue(6));

    // Anchor is the first displayed row: Shift+click row 2 selects 0..2.
    fireEvent.click(cardAt(2), { shiftKey: true });
    expect(selectedFlags()).toEqual([true, true, true, false, false, false]);

    // Ctrl+click toggles row 5 ON and moves the anchor to row 5.
    fireEvent.click(cardAt(5), { ctrlKey: true });
    expect(selectedFlags()).toEqual([true, true, true, false, false, true]);

    // The next Shift+click ranges from the NEW anchor (row 5) down to row 3.
    fireEvent.click(cardAt(3), { shiftKey: true });
    expect(selectedFlags()).toEqual([false, false, false, true, true, true]);
  });

  it("with search active selects every current hit (including beyond the page) and only hits", async () => {
    await seedMany(60, "match");
    await seedMany(5, "other");
    await renderWithRows(50);

    const searchInput = screen.getByPlaceholderText(en.omnibox.placeholder);
    fireEvent.change(searchInput, { target: { value: "match" } });

    // The new query is pending: the previous listing is gone until the worker
    // answers, so waiting for rows to return proves we act on the hits.
    expect(screen.queryAllByRole("row")).toHaveLength(0);
    await waitFor(
      () => {
        expect(screen.getAllByRole("row")).toHaveLength(50);
      },
      { timeout: 4000 },
    );

    expect(pressCtrlA()).toBe(true);

    expect(selectedFlags()).toEqual(allTrue(50));
    // 60 hits selected, NOT the 5 non-matching files also in the folder.
    expect(screen.getByText(selectedText(60))).not.toBeNull();
    expect(screen.queryByText(selectedText(65))).toBeNull();

    // Anchor is the first displayed search hit.
    fireEvent.click(cardAt(1), { shiftKey: true });
    expect(selectedFlags().slice(0, 3)).toEqual([true, true, false]);
  });

  it("consumes the chord but does nothing on the virtual root", async () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root-A", name: "Root A" },
          { id: "root-B", name: "Root B" },
        ],
      });
    });
    await renderWithRows(2, {
      currentFolderId: VIRTUAL_ROOT_ID,
      currentFolderName: VIRTUAL_ROOT_NAME,
    });

    expect(pressCtrlA()).toBe(true);

    expect(selectedFlags()).toEqual([false, false]);
    expect(screen.queryByText(en.drive.select_all)).toBeNull();
  });

  it("consumes the chord but does nothing on an empty listing", async () => {
    render(<MainContent {...baseProps} />);
    await screen.findByText(en.drive.no_audio);

    expect(pressCtrlA()).toBe(true);

    expect(screen.queryAllByRole("row")).toHaveLength(0);
    expect(screen.queryByText(en.drive.select_all)).toBeNull();
  });

  it("still runs when focus is on a row/card or a checkbox", async () => {
    await seedSix();
    await renderWithRows(6);

    cardAt(0).focus();
    expect(document.activeElement).toBe(cardAt(0));
    expect(pressCtrlA(cardAt(0))).toBe(true);
    expect(selectedFlags()).toEqual(allTrue(6));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(selectedFlags()).toEqual(allTrue(6).map(() => false));

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    document.body.appendChild(checkbox);
    try {
      checkbox.focus();
      expect(document.activeElement).toBe(checkbox);
      expect(pressCtrlA(checkbox)).toBe(true);
      expect(selectedFlags()).toEqual(allTrue(6));
    } finally {
      checkbox.remove();
    }
  });

  it("stands down for the search input, text inputs, textarea and contenteditable", async () => {
    await seedSix();
    await renderWithRows(6);

    const searchInput = screen.getByPlaceholderText(en.omnibox.placeholder);
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);
    expect(pressCtrlA(searchInput)).toBe(false);
    expect(selectedFlags()).toEqual(allTrue(6).map(() => false));

    const textInput = document.createElement("input");
    textInput.type = "text";
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    document.body.append(textInput, textarea, editable);
    try {
      for (const target of [textInput, textarea, editable]) {
        target.focus();
        expect(document.activeElement).toBe(target);
        expect(pressCtrlA(target)).toBe(false);
        expect(selectedFlags()).toEqual(allTrue(6).map(() => false));
      }
    } finally {
      textInput.remove();
      textarea.remove();
      editable.remove();
    }
  });

  it("stands down while focus is inside the docked queue panel", async () => {
    await seedSix();
    await renderWithRows(
      6,
      {},
      <div data-testid="queue-panel">
        <button type="button" data-testid="queue-row">
          Queue row
        </button>
      </div>,
    );

    const queueRow = screen.getByTestId("queue-row");
    queueRow.focus();
    expect(document.activeElement).toBe(queueRow);

    expect(pressCtrlA(queueRow)).toBe(false);
    expect(selectedFlags()).toEqual(allTrue(6).map(() => false));
    expect(screen.queryByText(en.drive.select_all)).toBeNull();
  });

  it("stands down while a blocking modal is open", async () => {
    await seedSix();
    await renderWithRows(6, { token: "tok" });

    fireEvent.click(screen.getByText(en.drive.new_folder));
    expect(
      screen.getByPlaceholderText(en.drive.folder_name_placeholder),
    ).toBeTruthy();
    // Move focus off the modal's text input so only the overlay flag matters.
    (document.activeElement as HTMLElement | null)?.blur();

    expect(pressCtrlA()).toBe(false);
    expect(selectedFlags()).toEqual(allTrue(6).map(() => false));
  });

  it("stands down while Now Playing is open or a portalled menu exists", async () => {
    await seedSix();
    const { unmount } = render(<MainContent {...baseProps} isNowPlayingOpen />);
    await waitFor(() => {
      expect(screen.getAllByRole("row")).toHaveLength(6);
    });
    expect(pressCtrlA()).toBe(false);
    expect(selectedFlags()).toEqual(allTrue(6).map(() => false));
    unmount();

    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    try {
      await renderWithRows(6);
      expect(pressCtrlA()).toBe(false);
      expect(selectedFlags()).toEqual(allTrue(6).map(() => false));
    } finally {
      menu.remove();
    }
  });
});
