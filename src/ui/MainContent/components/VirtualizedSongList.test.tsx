// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRef, type ComponentProps, type RefObject } from "react";
import type { DriveItem } from "../../../types";
import en from "../../../locales/en/translation.json";
import viLocale from "../../../locales/vi/translation.json";
import {
  VirtualizedSongList,
  type VirtualizedSongListHandle,
} from "./VirtualizedSongList";
import {
  DEFAULT_LIST_COLUMNS_CONFIG,
  assignOptionalColumn,
  setMetadataField,
} from "../../../utils/listColumnsConfig";

// Resolve keys against the active locale resources (same harness as
// QueuePanel.test): assertions read the shipped copy instead of hard-coded
// fallbacks.
let activeTranslation: Record<string, unknown> = en;
vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = activeTranslation;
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
      t: (key: string, fallback?: unknown): string =>
        resolveKey(key) ?? (typeof fallback === "string" ? fallback : key),
    }),
    // MoreMenu's import chain reaches src/i18n, which calls
    // i18n.use(initReactI18next) — stub it like SongCard.test does.
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

// jsdom has no layout, so the real virtualizer renders nothing. Mock it to
// render every item (virtualization itself is covered by the MainContent
// windowing tests); the rows are the subject here. scrollToIndex is shared
// across per-render virtualizer objects so the keyboard model can assert it.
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
        })),
      getTotalSize: () => count * 92,
      measureElement: vi.fn(),
      scrollToIndex: scrollToIndexSpy,
      containerRef: { current: null },
    }),
  ),
}));

const pinMocks = vi.hoisted(() => ({
  pinnedIds: new Set<string>(),
  listeners: new Set<() => void>(),
  setPinned(ids: string[]) {
    pinMocks.pinnedIds = new Set(ids);
    for (const listener of pinMocks.listeners) listener();
  },
}));
// Mirrors the real hook's live subscription: updating the set notifies mounted
// consumers, so the memoized list re-renders on its own (not via new props).
vi.mock("../../../hooks/usePinnedIds", async () => {
  const React = await import("react");
  return {
    usePinnedIds: () =>
      React.useSyncExternalStore(
        (onStoreChange) => {
          pinMocks.listeners.add(onStoreChange);
          return () => {
            pinMocks.listeners.delete(onStoreChange);
          };
        },
        () => pinMocks.pinnedIds,
      ),
  };
});

// Metadata loading (Drive API + debounce) is out of scope here; the card only
// needs a deterministic title so click/keyboard expectations stay stable.
vi.mock("../hooks/useSongCardMetadata", () => ({
  useSongCardMetadata: ({ item }: { item: DriveItem }) => ({
    meta: {
      title: item.title,
      artist: null,
      duration: 0,
      durationEstimated: false,
      loaded: false,
    },
    coverUrl: null,
    clearCover: vi.fn(),
  }),
}));

function makeItem(index: number, over: Partial<DriveItem> = {}): DriveItem {
  return {
    id: `id${String(index)}`,
    title: `Song ${String(index)}`,
    isFolder: false,
    trackInfo: {
      id: `id${String(index)}`,
      title: `Song ${String(index)}`,
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: `song${String(index)}.mp3`,
    },
    ...over,
  };
}

function makeItems(count: number): DriveItem[] {
  return Array.from({ length: count }, (_, index) => makeItem(index));
}

const scrollElementRef: RefObject<HTMLElement | null> = { current: null };

type ListProps = ComponentProps<typeof VirtualizedSongList>;

function renderList(overrides: Partial<ListProps> = {}) {
  const props: ListProps = {
    items: makeItems(3),
    scrollElementRef,
    onPlay: vi.fn(),
    onOpenFolder: vi.fn(),
    token: "tok",
    currentFolderId: "root",
    currentFolderName: "Root",
    folderHistory: [],
    flashTarget: null,
    currentTrackId: undefined,
    onRefresh: vi.fn(),
    isSelectionMode: false,
    selectedIds: new Set<string>(),
    onToggleSelection: vi.fn(),
    onEnableSelectionMode: vi.fn(),
    onBulkMoveClick: vi.fn(),
    onBulkDeleteClick: vi.fn(),
    ...overrides,
  };
  const view = render(<VirtualizedSongList {...props} />);
  return { props, view };
}

function rowAt(index: number): HTMLElement {
  const row = screen.getAllByRole("row")[index];
  if (!row) throw new Error(`missing row ${String(index)}`);
  return row;
}

beforeEach(() => {
  scrollToIndexSpy.mockClear();
  pinMocks.pinnedIds = new Set<string>();
  pinMocks.listeners.clear();
});

afterEach(() => {
  cleanup();
  activeTranslation = en;
});

describe("VirtualizedSongList grid semantics (P2-03-2)", () => {
  it("container là grid có tên; mỗi item là row với aria-rowindex + gridcell", () => {
    renderList();

    const grid = screen.getByRole("grid", { name: en.drive.song_list });
    expect(grid.getAttribute("aria-rowcount")).toBe("3");
    expect(grid.getAttribute("aria-colcount")).toBe("1");
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(3);
    rows.forEach((row, index) => {
      expect(row.getAttribute("aria-rowindex")).toBe(String(index + 1));
      expect(within(row).getAllByRole("gridcell")).toHaveLength(1);
    });
  });

  it("không selection mode: row đang phát aria-selected=true, không có aria-multiselectable", () => {
    renderList({ currentTrackId: "id1" });

    expect(
      screen.getByRole("grid").getAttribute("aria-multiselectable"),
    ).toBeNull();
    expect(rowAt(1).getAttribute("aria-selected")).toBe("true");
    expect(rowAt(0).getAttribute("aria-selected")).toBe("false");
  });

  it("không selection mode: row đang phát và row được locate chọn (selectedIds) aria-selected=true", () => {
    renderList({ selectedIds: new Set(["id1"]) });

    expect(
      screen.getByRole("grid").getAttribute("aria-multiselectable"),
    ).toBeNull();
    expect(rowAt(1).getAttribute("aria-selected")).toBe("true");
    expect(rowAt(0).getAttribute("aria-selected")).toBe("false");
  });

  it("selection mode: aria-multiselectable=true + aria-selected theo selectedIds", () => {
    renderList({ isSelectionMode: true, selectedIds: new Set(["id1"]) });

    expect(screen.getByRole("grid").getAttribute("aria-multiselectable")).toBe(
      "true",
    );
    expect(rowAt(1).getAttribute("aria-selected")).toBe("true");
    expect(rowAt(0).getAttribute("aria-selected")).toBe("false");
  });

  it("focusRow đặt active row, focus grid và aria-activedescendant trỏ đúng row", () => {
    const listRef = createRef<VirtualizedSongListHandle>();
    renderList({ ref: listRef, items: makeItems(5) });

    act(() => {
      listRef.current?.focusRow(3);
    });

    const grid = screen.getByRole("grid");
    expect(document.activeElement).toBe(grid);
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-3");
  });

  it("focus vào grid → active bắt đầu từ row đang phát", () => {
    renderList({ currentTrackId: "id1" });

    const grid = screen.getByRole("grid");
    expect(grid.getAttribute("aria-activedescendant")).toBeNull();

    fireEvent.focus(grid);
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-1");
  });

  it("ArrowDown/Up (wrap), Home/End, PageDown/Up đổi active + scrollToIndex; focus quay về grid", () => {
    renderList({ items: makeItems(12) });

    const grid = screen.getByRole("grid");
    expect(grid.getAttribute("aria-activedescendant")).toBeNull();

    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-0");
    expect(scrollToIndexSpy).toHaveBeenLastCalledWith(0, { align: "auto" });

    fireEvent.keyDown(grid, { key: "End" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-11");

    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-0");

    fireEvent.keyDown(grid, { key: "ArrowUp" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-11");

    fireEvent.keyDown(grid, { key: "PageUp" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-1");

    fireEvent.keyDown(grid, { key: "PageDown" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-11");

    fireEvent.keyDown(grid, { key: "Home" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-0");
    expect(document.activeElement).toBe(grid);
  });

  it("Enter/Space activate row đang active: folder → onOpenFolder, track → onPlay", () => {
    const folder = makeItem(0, {
      isFolder: true,
      trackInfo: undefined,
      title: "My Folder",
    });
    const { props } = renderList({ items: [folder, makeItem(1)] });

    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-0");

    fireEvent.keyDown(grid, { key: "Enter" });
    expect(props.onOpenFolder).toHaveBeenCalledWith("id0", "My Folder");

    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: " " });
    expect(props.onPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "id1" }),
    );
  });

  it("folder có parentId (search hit) → activate truyền parentId như click SongCard", () => {
    const folder = makeItem(0, {
      isFolder: true,
      trackInfo: undefined,
      parentId: "parent-x",
    });
    const { props } = renderList({ items: [folder] });

    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });

    expect(props.onOpenFolder).toHaveBeenCalledWith(
      "id0",
      "Song 0",
      "parent-x",
    );
  });

  it("selection mode: Enter trên track toggle selection thay vì play", () => {
    const onToggleSelection = vi.fn();
    const { props } = renderList({ isSelectionMode: true, onToggleSelection });

    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });

    expect(onToggleSelection).toHaveBeenCalledTimes(1);
    expect(onToggleSelection).toHaveBeenCalledWith("id0");
    expect(props.onPlay).not.toHaveBeenCalled();
    expect(props.onOpenFolder).not.toHaveBeenCalled();
  });

  it("guard: phím trên control con (menu trigger) do menu xử lý, grid không điều hướng", () => {
    renderList();

    const menuTrigger = within(rowAt(0)).getByRole("button", {
      name: en.common.more_actions,
    });
    fireEvent.keyDown(menuTrigger, { key: "ArrowDown" });

    // The trigger consumed the key (APG: ArrowDown opens the menu)…
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    // …and the grid did not run its own navigation (no scrollToIndex).
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
  });

  it("Enter trên card đang focus: card tự activate, grid KHÔNG activate lần hai", () => {
    const { props } = renderList();

    const card = within(rowAt(1)).getAllByRole("button")[0] as HTMLElement;
    fireEvent.keyDown(card, { key: "Enter" });

    expect(props.onPlay).toHaveBeenCalledTimes(1);
    expect(props.onPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "id1" }),
    );
  });
});

describe("VirtualizedSongList sports match navigation (B2)", () => {
  const sportsMatch = {
    accountId: "me@example.com",
    id: "abc123",
    kickoff: Date.now() - 30 * 60_000,
    leagueKey: "epl",
    leagueName: "Premier League",
    homeTeam: "Home",
    awayTeam: "Away",
    title: "Home vs Away",
    kickoffUtc: "2027-01-15T12:00:00Z",
    status: "live",
    sources: ["espn"],
    updatedAt: 1,
  };

  function sportsItem(): DriveItem {
    return {
      id: "sports-match:abc123",
      title: "Home vs Away",
      isFolder: false,
      sourceKind: "sports",
      parentId: "sports",
      sportsMatch,
    };
  }

  it("click on a match card opens the synthetic match detail folder", () => {
    const { props } = renderList({ items: [sportsItem()] });
    fireEvent.click(screen.getByTestId("sports-match-card"));
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      "sports-match:abc123",
      "Home vs Away",
      "sports",
    );
    expect(props.onPlay).not.toHaveBeenCalled();
  });

  it("keyboard activate on a match row opens the match detail folder with parentId", () => {
    const { props } = renderList({ items: [sportsItem()] });
    // Enable keyboard navigation by rendering the grid as focusable via the
    // hook's default (off in tests); activate directly through card Enter.
    fireEvent.keyDown(screen.getByTestId("sports-match-card"), {
      key: "Enter",
    });
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      "sports-match:abc123",
      "Home vs Away",
      "sports",
    );
  });
});

describe("VirtualizedSongList focus ring theo modality (Slice B)", () => {
  it("B1: focus nguồn chuột (pointerdown trên grid) → KHÔNG ring, active vẫn được set", () => {
    renderList();

    const grid = screen.getByRole("grid");
    fireEvent.pointerDown(grid);
    fireEvent.focus(grid);

    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-0");
    expect(rowAt(0).className).not.toContain("ring-2");
  });

  it("B2: focus nguồn bàn phím (không pointerdown) → ring trên active row", () => {
    renderList();

    fireEvent.focus(screen.getByRole("grid"));

    expect(rowAt(0).className).toContain("ring-2");
  });

  it("B3: blur → ring biến mất", () => {
    renderList();

    const grid = screen.getByRole("grid");
    fireEvent.focus(grid);
    expect(rowAt(0).className).toContain("ring-2");

    fireEvent.blur(grid);
    expect(rowAt(0).className).not.toContain("ring-2");
  });

  it("B4: sau pointer interaction, focus bàn phím kế tiếp vẫn ring (không stale flag)", async () => {
    renderList();

    const grid = screen.getByRole("grid");
    fireEvent.pointerDown(grid);
    fireEvent.focus(grid);
    expect(rowAt(0).className).not.toContain("ring-2");

    fireEvent.blur(grid);
    // The pointer flag only lives for the pointerdown macrotask; flush it so
    // the next focus is a clean keyboard focus (the stale-flag regression).
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, 0);
    });

    fireEvent.focus(grid);
    expect(rowAt(0).className).toContain("ring-2");
  });
});

describe("VirtualizedSongList hideRowMenus (virtual root)", () => {
  it("renders the row MoreMenu trigger by default", () => {
    renderList();

    expect(
      within(rowAt(0)).getByRole("button", {
        name: en.common.more_actions,
      }),
    ).toBeTruthy();
  });

  it("omits every row MoreMenu trigger and context menu when hideRowMenus is true", () => {
    renderList({
      hideRowMenus: true,
      items: [makeItem(0, { isFolder: true })],
    });

    expect(
      within(rowAt(0)).queryByRole("button", {
        name: en.common.more_actions,
      }),
    ).toBeNull();

    const card = within(rowAt(0)).getAllByRole("button")[0];
    if (!card) throw new Error("expected the card button");
    fireEvent.contextMenu(card);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});

describe("VirtualizedSongList pin badges", () => {
  it("shows a badge only on pinned rows and updates reactively when pins change", () => {
    pinMocks.pinnedIds = new Set(["id0"]);
    renderList();

    expect(within(rowAt(0)).getByTestId("pin-badge")).toBeTruthy();
    expect(within(rowAt(1)).queryByTestId("pin-badge")).toBeNull();
    expect(within(rowAt(2)).queryByTestId("pin-badge")).toBeNull();

    // Unpin every item: the live hook notifies the mounted list and the
    // memoized SongCards must drop their badges without new props.
    act(() => {
      pinMocks.setPinned([]);
    });
    expect(screen.queryAllByTestId("pin-badge")).toHaveLength(0);

    // Re-pin a different row: the badge moves reactively.
    act(() => {
      pinMocks.setPinned(["id2"]);
    });
    expect(within(rowAt(0)).queryByTestId("pin-badge")).toBeNull();
    expect(within(rowAt(2)).getByTestId("pin-badge")).toBeTruthy();
  });

  it("shows the badge on a pinned folder row", () => {
    pinMocks.pinnedIds = new Set(["id0"]);
    renderList({ items: [makeItem(0, { isFolder: true })] });

    expect(within(rowAt(0)).getByTestId("pin-badge")).toBeTruthy();
  });
});

describe("VirtualizedSongList signed-out root rows", () => {
  const rootNeedsLogin = (over: Partial<DriveItem> = {}): DriveItem =>
    makeItem(0, {
      id: "root-google",
      title: "Cộng đồng Hi-Res",
      isFolder: true,
      sourceKind: "google",
      trackInfo: undefined,
      needsLogin: true,
      ...over,
    });

  it("renders dimmed root rows with the Needs login label and blocks click + keyboard open", () => {
    const { props } = renderList({
      items: [rootNeedsLogin()],
      hideRowMenus: true,
      hideRowColumns: true,
    });

    expect(screen.getByText("Cộng đồng Hi-Res")).toBeTruthy();
    expect(screen.getByText("Needs login")).toBeTruthy();
    expect(screen.queryByText("Folders")).toBeNull();

    const card = screen.getByRole("button", { name: /Cộng đồng Hi-Res/ });
    expect(card.getAttribute("aria-disabled")).toBe("true");
    expect(card.className).toContain("cursor-not-allowed");
    expect(card.className).toContain("opacity-50");

    fireEvent.click(card);
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });

    const grid = screen.getByRole("grid");
    fireEvent.focus(grid);
    fireEvent.keyDown(grid, { key: "Enter" });
    fireEvent.keyDown(grid, { key: " " });

    expect(props.onOpenFolder).not.toHaveBeenCalled();
    expect(props.onPlay).not.toHaveBeenCalled();
  });

  it("renders the Vietnamese Cần đăng nhập label", () => {
    activeTranslation = viLocale;
    renderList({ items: [rootNeedsLogin()] });

    expect(screen.getByText("Cộng đồng Hi-Res")).toBeTruthy();
    expect(screen.getByText("Cần đăng nhập")).toBeTruthy();
    expect(screen.queryByText("Thư mục")).toBeNull();
  });

  it("keeps normal signed-in root rows labelled Folders and openable", () => {
    const { props } = renderList({
      items: [rootNeedsLogin({ needsLogin: false })],
      hideRowMenus: true,
      hideRowColumns: true,
    });

    expect(screen.getByText("Folders")).toBeTruthy();
    expect(screen.queryByText("Needs login")).toBeNull();
    const card = screen.getByRole("button", { name: /Cộng đồng Hi-Res/ });
    expect(card.className).not.toContain("cursor-not-allowed");
    fireEvent.click(card);
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      "root-google",
      "Cộng đồng Hi-Res",
    );
  });
});

describe("VirtualizedSongList Telegram playable rows", () => {
  it("keyboard Enter/Space on a Telegram track calls onPlay", () => {
    const telegramItem = makeItem(0, {
      id: "-1001:10",
      title: "TG Song",
      sourceKind: "telegram",
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
      trackInfo: {
        id: "-1001:10",
        title: "TG Song",
        artist: "TG Artist",
        streamUrl: "",
        source: "telegram",
        size: 1234,
        originalName: "tg.mp3",
        parentId: "telegram--1001",
        parentName: "Channel",
      },
    });
    const { props } = renderList({ items: [telegramItem] });
    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    fireEvent.keyDown(grid, { key: " " });
    expect(props.onPlay).toHaveBeenCalledTimes(2);
    expect(props.onPlay).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "-1001:10", source: "telegram" }),
    );
  });
});

describe("VirtualizedSongList keyboard card navigation setting", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it("OFF: grid leaves the tab order, ignores arrow/Enter/Space keys, and hides its active-row ring hook; click still plays", () => {
    localStorage.setItem("drplay_keyboard_card_navigation", "false");
    const { props } = renderList();
    const grid = screen.getByRole("grid");
    expect(grid.getAttribute("tabindex")).toBe("-1");
    expect(grid.getAttribute("data-keyboard-card-nav")).toBe("off");

    fireEvent.focus(grid);
    expect(grid.getAttribute("aria-activedescendant")).toBeNull();
    expect(rowAt(0).className).not.toContain("ring-2");

    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    fireEvent.keyDown(grid, { key: " " });
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
    expect(props.onPlay).not.toHaveBeenCalled();
    expect(props.onOpenFolder).not.toHaveBeenCalled();

    const card = within(rowAt(1)).getAllByRole("button")[0] as HTMLElement;
    expect(card.getAttribute("tabindex")).toBe("-1");
    fireEvent.click(card);
    expect(props.onPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "id1" }),
    );
  });

  it("ON: grid stays tabbable and keyboard navigation activates rows", () => {
    const { props } = renderList();
    const grid = screen.getByRole("grid");
    expect(grid.getAttribute("tabindex")).toBe("0");
    expect(grid.getAttribute("data-keyboard-card-nav")).toBeNull();

    fireEvent.focus(grid);
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(props.onPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "id0" }),
    );
  });
});

describe("VirtualizedSongList column/metadata config pass-through", () => {
  it("passes columnsConfig to rows and re-renders them on config change", () => {
    let config = assignOptionalColumn(DEFAULT_LIST_COLUMNS_CONFIG, 0, "type");
    config = setMetadataField(config, "artist", true);
    const { props, view } = renderList({
      items: [makeItem(0)],
      columnsConfig: config,
    });
    expect(
      view.container.querySelector('[data-column="type"]')?.textContent,
    ).toBe("mp3");
    const line = screen.getByTestId("song-card-metadata-line");
    expect(line.textContent).toBe("—");

    config = assignOptionalColumn(
      assignOptionalColumn(config, 0, null),
      1,
      "album",
    );
    view.rerender(<VirtualizedSongList {...props} columnsConfig={config} />);
    expect(view.container.querySelector('[data-column="type"]')).toBeNull();
    expect(
      view.container.querySelector('[data-column-placeholder="type"]'),
    ).toBeNull();
    expect(
      view.container.querySelector('[data-column="album"]')?.className,
    ).toContain("w-[160px]");
  });
});
