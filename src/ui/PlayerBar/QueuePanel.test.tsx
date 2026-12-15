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
import type { Track } from "../../types";
import { TABS } from "../../utils/driveConstants";
import { QueuePanel } from "./QueuePanel";
import type { QueuePanelProps } from "./QueuePanel";
import { usePlayerStore } from "../../store/playerStore";
import { removeTracksByFolderFromQueue } from "../../store/queueOps";
import en from "../../locales/en/translation.json";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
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
  const interpolate = (value: string, options: unknown): string =>
    typeof options === "object" && options !== null
      ? value.replace(/\{\{(\w+)\}\}/g, (match, token: string) => {
          const replacement = (options as Record<string, unknown>)[token];
          return typeof replacement === "string" ||
            typeof replacement === "number"
            ? String(replacement)
            : match;
        })
      : value;
  return {
    // Reached transitively through utils/pins -> syncSettings -> i18n when
    // MoreMenu imports the pin item; the real i18n init calls .use() on this.
    initReactI18next: { type: "3rdParty", init: () => undefined },
    useTranslation: () => ({
      // i18next parity for the shapes used here: plural suffix by count +
      // {{var}} interpolation (the queue renders counts via t(key, {count})).
      t: (key: string, options?: unknown): string => {
        const count =
          typeof options === "object" && options !== null
            ? (options as { count?: unknown }).count
            : undefined;
        const resolved =
          (typeof count === "number"
            ? resolveKey(`${key}_${count === 1 ? "one" : "other"}`)
            : undefined) ?? resolveKey(key);
        if (resolved !== undefined) return interpolate(resolved, options);
        return typeof options === "string" ? options : key;
      },
    }),
  };
});

// jsdom has no layout, so the real virtualizer reports an empty range and
// renders nothing. Mock it to render every item — virtualization itself is
// covered by the MainContent windowing tests; here the rows are the subject.
// Start/total stride mirrors QUEUE_ROW_HEIGHT (QueueRow) — bump together.
// scrollToIndex is shared across the per-render virtualizer objects so the
// keyboard model (QL-1) can be asserted on its calls.
const scrollToIndexSpy = vi.hoisted(() => vi.fn());
// Optional render-window cap so a test can simulate virtualization (fewer DOM
// rows than items); Infinity renders everything like before.
const virtualRenderLimit = vi.hoisted(() => ({
  count: Number.POSITIVE_INFINITY,
}));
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
        Array.from(
          { length: Math.min(count, virtualRenderLimit.count) },
          (_, index) => ({
            index,
            key: getItemKey ? getItemKey(index) : index,
            start: index * 84,
          }),
        ),
      getTotalSize: () => count * 84,
      measureElement: vi.fn(),
      scrollToIndex: scrollToIndexSpy,
    }),
  ),
}));

// queueOps persists through the kv store; the DB is out of scope here.
vi.mock("../../db/kv", () => ({
  set: vi.fn(() => Promise.resolve()),
}));

// MoreMenu's playlist submenu loads playlists from IndexedDB when a track
// menu opens; the DB is out of scope here (the menu's own suite covers it).
vi.mock("../../utils/playlists", () => ({
  getPlaylists: vi.fn(() => Promise.resolve([])),
  addTrackToPlaylist: vi.fn(() => Promise.resolve()),
}));

function makeTrack(id: string, over: Partial<Track> = {}): Track {
  return {
    id,
    title: `Song ${id}`,
    artist: `Artist ${id}`,
    streamUrl: `/drive-stream/${id}`,
    queueItemId: `q-${id}`,
    ...over,
  };
}

const T1 = makeTrack("t1");
const T2 = makeTrack("t2");
const T3 = makeTrack("t3");

function seedQueue(): void {
  usePlayerStore.setState({
    playbackQueue: [T1, T2, T3],
    originalQueue: [T1, T2, T3],
    currentTrack: T2,
    playMode: "normal",
  });
}

function makeProps(open: boolean): QueuePanelProps {
  return {
    open,
    onClose: vi.fn(),
    onSelectTrack: vi.fn(),
    activeTab: TABS.home,
  };
}

function renderPanel(open = true) {
  const props = makeProps(open);
  const view = render(<QueuePanel {...props} />);
  return { props, view };
}

function rowFor(title: string): HTMLElement {
  const row = screen.getByText(title).closest('[data-testid="queue-row"]');
  expect(row).not.toBeNull();
  return row as HTMLElement;
}

beforeEach(() => {
  scrollToIndexSpy.mockClear();
  virtualRenderLimit.count = Number.POSITIVE_INFINITY;
  seedQueue();
});

afterEach(() => {
  cleanup();
  virtualRenderLimit.count = Number.POSITIVE_INFINITY;
  usePlayerStore.setState({
    playbackQueue: [],
    originalQueue: [],
    currentTrack: null,
    playMode: "normal",
  });
});

describe("QueuePanel docked shell", () => {
  it("chưa từng mở → pane width 0, aria-hidden + inert, KHÔNG render nội dung", () => {
    renderPanel(false);

    const pane = screen.getByTestId("queue-panel");
    expect(pane.className).toContain("w-0");
    expect(pane.className).not.toContain("w-[400px]");
    // No left border in any state: the pane never draws a seam against the list.
    expect(pane.className).not.toContain("border-l");
    expect(pane.getAttribute("aria-hidden")).toBe("true");
    expect(pane.hasAttribute("inert")).toBe(true);
    expect(screen.queryByTestId("queue-overlay")).toBeNull();
    // QueuePanelDialog is lazy: nothing inside the shell before the first open.
    expect(screen.queryByText(en.queue.title)).toBeNull();
  });

  it("open=true → pane 400px không border, nội dung render, bỏ overlay/backdrop", () => {
    renderPanel(true);

    const pane = screen.getByTestId("queue-panel");
    expect(pane.className).toContain("shrink-0");
    expect(pane.className).toContain("w-[min(400px,45vw)]");
    expect(pane.className).not.toContain("w-0");
    expect(pane.className).not.toContain("border-l");
    expect(pane.getAttribute("aria-hidden")).toBe("false");
    expect(pane.hasAttribute("inert")).toBe(false);
    expect(pane.className).not.toContain("backdrop-blur");
    expect(screen.queryByTestId("queue-overlay")).toBeNull();
    expect(screen.getByText(en.queue.title)).toBeTruthy();
  });

  it("đóng sau khi mở → nội dung VẪN mount (exit animation) + pane co về 0, dialog pin 400px", () => {
    const { props, view } = renderPanel(true);
    expect(screen.getByText(en.queue.title)).toBeTruthy();

    view.rerender(<QueuePanel {...props} open={false} />);

    const pane = screen.getByTestId("queue-panel");
    expect(pane.className).toContain("w-0");
    expect(pane.className).not.toContain("border-l");
    expect(pane.getAttribute("aria-hidden")).toBe("true");
    expect(pane.hasAttribute("inert")).toBe(true);
    expect(screen.getByText(en.queue.title)).toBeTruthy();

    // Inner width is pinned: the 0-width pane must clip a 400px dialog, not
    // squish its content while the width transition plays.
    const dialog = pane.firstElementChild as HTMLElement;
    expect(dialog.className).toContain("w-[min(400px,45vw)]");
    expect(dialog.className).toContain("shrink-0");
  });
});

describe("QueuePanel content", () => {
  it("render đủ tracks; row current có aria-current và click KHÔNG gọi onSelectTrack; row khác click → onSelectTrack(track)", () => {
    const { props } = renderPanel();

    expect(screen.getAllByTestId("queue-row")).toHaveLength(3);
    const currentRow = rowFor("Song t2");
    expect(currentRow.getAttribute("aria-current")).toBe("true");

    fireEvent.click(currentRow);
    expect(props.onSelectTrack).not.toHaveBeenCalled();

    fireEvent.click(rowFor("Song t1").firstElementChild as HTMLElement);
    expect(props.onSelectTrack).toHaveBeenCalledTimes(1);
    expect(props.onSelectTrack).toHaveBeenCalledWith(T1);
  });

  it("search accent-insensitive ('co' match 'Có…') và no_results khi không khớp", () => {
    const accented = makeTrack("a1", {
      title: "Có Chàng Trai Viết Lên Cây",
      artist: "Phan Mạnh Quỳnh",
      queueItemId: "q-a1",
    });
    usePlayerStore.setState({
      playbackQueue: [accented, T2, T3],
      originalQueue: [accented, T2, T3],
      currentTrack: T2,
    });
    renderPanel();

    const input = screen.getByPlaceholderText(en.queue.search_placeholder);
    fireEvent.change(input, { target: { value: "co" } });

    expect(screen.getAllByTestId("queue-row")).toHaveLength(1);
    expect(screen.getByText("Có Chàng Trai Viết Lên Cây")).toBeTruthy();

    fireEvent.change(input, { target: { value: "zzz" } });
    expect(screen.queryAllByTestId("queue-row")).toHaveLength(0);
    expect(screen.getByText(en.queue.no_results)).toBeTruthy();
  });

  it("search 'dan' match 'Đàn…' (normalize đ→d)", () => {
    const accented = makeTrack("d1", {
      title: "Đàn Tranh",
      artist: "Ai Đó",
      queueItemId: "q-d1",
    });
    usePlayerStore.setState({
      playbackQueue: [accented, T2, T3],
      originalQueue: [accented, T2, T3],
      currentTrack: T2,
    });
    renderPanel();

    fireEvent.change(screen.getByPlaceholderText(en.queue.search_placeholder), {
      target: { value: "dan" },
    });

    expect(screen.getAllByTestId("queue-row")).toHaveLength(1);
    expect(screen.getByText("Đàn Tranh")).toBeTruthy();
  });

  it("không còn 4 nút mode (guard chống tái xuất hiện) nhưng search + select_multiple vẫn hiện", () => {
    renderPanel();

    // Play-mode switch moved to the PlayerBar cycle: none of the 4 direct
    // mode buttons may reappear in the drawer. Labels are literals on
    // purpose — the queue.mode_* i18n keys were deleted with the buttons.
    for (const label of ["Normal", "Shuffle", "Repeat all", "Repeat one"]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }

    // Search + multi-select entry point stay on the same row.
    expect(
      screen.getByPlaceholderText(en.queue.search_placeholder),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    ).toBeTruthy();
  });

  it("selection: checkbox chỉ ở row không phải current; bulk remove xoá đúng 2 item, giữ current, thoát selection mode", () => {
    renderPanel();

    fireEvent.click(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    );

    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);

    fireEvent.click(checkboxes[0] as HTMLElement);
    fireEvent.click(checkboxes[1] as HTMLElement);

    fireEvent.click(screen.getByTestId("queue-remove-selected"));

    const state = usePlayerStore.getState();
    expect(state.playbackQueue).toEqual([T2]);
    expect(state.originalQueue).toEqual([T2]);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
  });

  it("queue rỗng → hiện queue.empty (khác no_results)", () => {
    usePlayerStore.setState({
      playbackQueue: [],
      originalQueue: [],
      currentTrack: null,
    });
    renderPanel();

    expect(screen.getByText(en.queue.empty)).toBeTruthy();
    expect(screen.queryByText(en.queue.no_results)).toBeNull();
  });

  it("Escape → onClose chỉ khi pane đang mở; click trong pane KHÔNG đóng", () => {
    const { props } = renderPanel(true);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("queue-panel"));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape khi pane đã đóng → KHÔNG gọi onClose", () => {
    const { props, view } = renderPanel(true);
    view.rerender(<QueuePanel {...props} open={false} />);

    fireEvent.keyDown(window, { key: "Escape" });

    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("Escape trong input khi query non-empty → clear query, drawer vẫn mở (QSI-1)", () => {
    const { props } = renderPanel(true);

    const input = screen.getByPlaceholderText(en.queue.search_placeholder);
    fireEvent.change(input, { target: { value: "t1" } });
    expect((input as HTMLInputElement).value).toBe("t1");

    fireEvent.keyDown(input, { key: "Escape" });

    expect((input as HTMLInputElement).value).toBe("");
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("queue-row")).toHaveLength(3);
  });

  it("Escape trong input khi query rỗng → event nổi lên window, drawer đóng như cũ (QSI-1)", () => {
    const { props } = renderPanel(true);

    fireEvent.keyDown(
      screen.getByPlaceholderText(en.queue.search_placeholder),
      {
        key: "Escape",
      },
    );

    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("Escape khi row menu mở → chỉ menu đóng, drawer KHÔNG đóng (QP-3)", () => {
    const { props } = renderPanel(true);

    fireEvent.click(within(rowFor("Song t1")).getByRole("button"));
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

    // Dispatch on an element (not window): only a real propagation path can
    // prove the menu's document listener stops the press before the drawer's
    // window listener.
    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("Escape khi DownloadDialog mở trên drawer → chỉ dialog đóng, drawer giữ nguyên (QP-3)", () => {
    const { props } = renderPanel(true);

    fireEvent.click(within(rowFor("Song t1")).getByRole("button"));
    fireEvent.click(
      screen.getByRole("menuitem", { name: en.menu.download_song }),
    );
    expect(screen.getByText(en.menu.download_title)).not.toBeNull();

    fireEvent.keyDown(screen.getByText(en.menu.download_title), {
      key: "Escape",
    });

    expect(screen.queryByText(en.menu.download_title)).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
  });
});

describe("QueueList grid semantics + keyboard model (QL-1)", () => {
  it("container là grid có tên; mỗi entry là row với aria-rowindex + gridcell; row đang phát selected", () => {
    renderPanel();

    const grid = screen.getByRole("grid", { name: en.queue.title });
    expect(grid.getAttribute("aria-rowcount")).toBe("3");
    expect(grid.getAttribute("aria-colcount")).toBe("1");
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(3);
    rows.forEach((row, index) => {
      expect(row.getAttribute("aria-rowindex")).toBe(String(index + 1));
      expect(within(row).getAllByRole("gridcell")).toHaveLength(1);
    });
    // T2 is the playing row (index 1) → the selected row.
    expect(rows[1]?.getAttribute("aria-selected")).toBe("true");
    expect(rows[0]?.getAttribute("aria-selected")).toBe("false");
  });

  it("ArrowDown/End/Home di chuyển aria-activedescendant + scrollToIndex; Enter activate row đang active", () => {
    const { props } = renderPanel();

    const grid = screen.getByRole("grid");
    expect(grid.getAttribute("aria-activedescendant")).toBeNull();

    // No active row yet → navigation starts from the playing row (index 1).
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("queue-option-2");
    expect(scrollToIndexSpy).toHaveBeenCalledWith(2, { align: "auto" });

    fireEvent.keyDown(grid, { key: "Enter" });
    expect(props.onSelectTrack).toHaveBeenCalledWith(T3);

    fireEvent.keyDown(grid, { key: "Home" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("queue-option-0");

    fireEvent.keyDown(grid, { key: "End" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("queue-option-2");
  });

  it("Enter khi active là row đang phát → không activate (playing row không phải control)", () => {
    const { props } = renderPanel();

    const grid = screen.getByRole("grid");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("queue-option-2");

    fireEvent.keyDown(grid, { key: "ArrowUp" });
    expect(grid.getAttribute("aria-activedescendant")).toBe("queue-option-1");

    fireEvent.keyDown(grid, { key: "Enter" });
    expect(props.onSelectTrack).not.toHaveBeenCalled();
  });

  it("aria-multiselectable=true chỉ khi selection mode bật (APG multi-select grid)", () => {
    renderPanel();
    expect(
      screen.getByRole("grid").getAttribute("aria-multiselectable"),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    );

    expect(screen.getByRole("grid").getAttribute("aria-multiselectable")).toBe(
      "true",
    );
  });

  it("click row → sync aria-activedescendant về row vừa click; Enter sau đó activate đúng row (P2-13b-1)", () => {
    const { props } = renderPanel();

    const grid = screen.getByRole("grid");
    expect(grid.getAttribute("aria-activedescendant")).toBeNull();

    fireEvent.click(rowFor("Song t3").firstElementChild as HTMLElement);
    expect(props.onSelectTrack).toHaveBeenCalledWith(T3);

    // Click đồng bộ anchor: ring/activedescendant trỏ row vừa click, nên
    // Enter kế tiếp activate chính row đó (không phải row đang-phát cũ).
    expect(grid.getAttribute("aria-activedescendant")).toBe("queue-option-2");
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(props.onSelectTrack).toHaveBeenCalledTimes(2);
    expect(props.onSelectTrack).toHaveBeenLastCalledWith(T3);
  });
});

describe("QueuePanel card rows (SongCard clone) + 1 nút close", () => {
  it("drawer chỉ còn 1 nút close (X), không có nút Close footer", () => {
    renderPanel(true);

    expect(
      screen.getAllByRole("button", { name: en.settings.close }),
    ).toHaveLength(1);
  });

  it("hàng queue clone SongCard: card bg + hover lift/shadow, cao 84px", () => {
    renderPanel(true);

    // Row presentation now clones SongCard (48px tile + p-3 card): the idle
    // card bg, hover lift and shadow live on the inner card, the outer row
    // root pins QUEUE_ROW_HEIGHT (84 = 72 card [48 tile + 12+12 padding]
    // + 12 gap mirroring the file tab pb-3 spacing).
    const row = rowFor("Song t1");
    const card = row.firstElementChild as HTMLElement;
    expect(card.className).toContain("bg-[#F8F9FA]");
    expect(card.className).toContain("hover:shadow-md");
    expect(card.className).toContain("group-hover:-translate-y-1");
    expect(row.style.height).toBe("84px");
  });
});

describe("QueuePanel row lift parity: menu trigger follows the card (MyDrive SongCard)", () => {
  // The row menu is a sibling of the card (not nested inside it), so it needs
  // its own lift to stay glued to the card while hovering. Two things must
  // hold at once:
  //   1. the base classes keep it absolute + vertically centered (right-3,
  //      top-1/2, -translate-y-1/2);
  //   2. the hover state must re-state the -50% centering AND the lift,
  //      because Tailwind v4 compiles every translate utility to the SAME
  //      --tw-translate-y custom property. A plain `group-hover:-translate-y-1`
  //      would overwrite the calc(1/2 * 100% * -1) centering and drop the
  //      menu ~half its own height on hover — verified against the v4
  //      compiler output, not assumed.
  const MENU_BASE = [
    "absolute",
    "right-3",
    "top-1/2",
    "-translate-y-1/2",
  ] as const;
  const MENU_LIFT = "group-hover:translate-y-[calc(-50%-0.25rem)]";

  // MoreMenu renders <div class="relative"><button aria-haspopup="menu">, so
  // the trigger's nearest .absolute ancestor is the row's menu wrapper.
  function menuWrapper(row: HTMLElement): HTMLElement {
    const trigger = row.querySelector('[aria-haspopup="menu"]');
    expect(trigger).not.toBeNull();
    const wrapper = (trigger as HTMLElement).closest(".absolute");
    expect(wrapper).not.toBeNull();
    return wrapper as HTMLElement;
  }

  it("track row: menu wrapper keeps its centering and lifts in sync with the card", () => {
    renderPanel(true);

    const row = rowFor("Song t1");
    const card = row.firstElementChild as HTMLElement;
    const wrapper = menuWrapper(row);

    // Card lifts (unchanged behavior contract) …
    expect(card.className).toContain("group-hover:-translate-y-1");
    // … and the menu travels with it.
    for (const cls of MENU_BASE) expect(wrapper.className).toContain(cls);
    expect(wrapper.className).toContain(MENU_LIFT);
    expect(wrapper.className).toContain("transition-all");
    expect(wrapper.className).toContain("duration-300");
  });

  it("current row: menu does NOT lift because the current card never lifts", () => {
    renderPanel(true);

    const row = rowFor("Song t2");
    expect(row.getAttribute("aria-current")).toBe("true");
    const card = row.firstElementChild as HTMLElement;
    const wrapper = menuWrapper(row);

    // The playing card has no lift, so its menu must not move either —
    // otherwise the trigger would slide out of a card that stays put.
    expect(card.className).not.toContain("group-hover:-translate-y-1");
    expect(wrapper.className).not.toContain(MENU_LIFT);
    // Centering still pinned.
    for (const cls of MENU_BASE) expect(wrapper.className).toContain(cls);
  });

  it("folder row: menu wrapper lifts in sync with the card", () => {
    const F1A = makeTrack("f1a", {
      folderGroupId: "f1",
      folderGroupName: "Album F1",
    });
    const F1B = makeTrack("f1b", {
      folderGroupId: "f1",
      folderGroupName: "Album F1",
    });
    usePlayerStore.setState({
      playbackQueue: [F1A, F1B, makeTrack("loose")],
      originalQueue: [F1A, F1B, makeTrack("loose")],
      currentTrack: null,
      playMode: "normal",
    });
    renderPanel();

    const row = screen.getByTestId("queue-folder-row");
    const card = row.firstElementChild as HTMLElement;
    const wrapper = menuWrapper(row);

    expect(card.className).toContain("group-hover:-translate-y-1");
    for (const cls of MENU_BASE) expect(wrapper.className).toContain(cls);
    expect(wrapper.className).toContain(MENU_LIFT);
    expect(wrapper.className).toContain("transition-all");
    expect(wrapper.className).toContain("duration-300");
  });
});

describe("QueuePanel folder drill-down", () => {
  const F1A = makeTrack("f1a", {
    folderGroupId: "f1",
    folderGroupName: "Album F1",
  });
  const F1B = makeTrack("f1b", {
    folderGroupId: "f1",
    folderGroupName: "Album F1",
  });
  const F1C = makeTrack("f1c", {
    folderGroupId: "f1",
    folderGroupName: "Album F1",
  });
  const LOOSE = makeTrack("loose");

  function seedFolderQueue(currentTrack: Track | null = null): void {
    usePlayerStore.setState({
      playbackQueue: [F1A, F1B, LOOSE, F1C],
      originalQueue: [F1A, F1B, LOOSE, F1C],
      currentTrack,
      playMode: "normal",
    });
  }

  it("root view: folder row hiện 1 lần (tên + count), 3 bài con ẩn, loose track hiện", () => {
    seedFolderQueue();
    renderPanel();

    const folderRows = screen.getAllByTestId("queue-folder-row");
    expect(folderRows).toHaveLength(1);
    expect(folderRows[0]?.textContent).toContain("Album F1");
    expect(folderRows[0]?.textContent).toContain("3 items");

    expect(screen.queryByText("Song f1a")).toBeNull();
    expect(screen.queryByText("Song f1b")).toBeNull();
    expect(screen.queryByText("Song f1c")).toBeNull();
    expect(screen.getByText("Song loose")).toBeTruthy();
    expect(screen.getAllByTestId("queue-row")).toHaveLength(1);
  });

  it("click folder row → drill-down: 3 file con + nút back; click back → về root", () => {
    seedFolderQueue();
    renderPanel();

    openFolderRow();

    expect(screen.queryByTestId("queue-folder-row")).toBeNull();
    expect(screen.getAllByTestId("queue-row")).toHaveLength(3);
    for (const title of ["Song f1a", "Song f1b", "Song f1c"]) {
      expect(screen.getByText(title)).toBeTruthy();
    }
    expect(screen.queryByText("Song loose")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: en.queue.back }));

    expect(screen.getAllByTestId("queue-folder-row")).toHaveLength(1);
    expect(screen.getAllByTestId("queue-row")).toHaveLength(1);
    expect(screen.getByText("Song loose")).toBeTruthy();
  });

  it("containsCurrent: current nằm trong folder → title folder row dùng text-brand-text!", () => {
    seedFolderQueue(F1B);
    renderPanel();

    const title = screen.getByTestId("queue-folder-row").querySelector("h3");
    expect(title?.className).toContain("text-brand-text!");
    expect(title?.className).not.toContain("text-gray-800");
  });

  it("xoá hết member khi đang mở folder → tự về root, không kẹt view", () => {
    seedFolderQueue();
    renderPanel();
    openFolderRow();
    expect(screen.getAllByTestId("queue-row")).toHaveLength(3);

    act(() => {
      removeTracksByFolderFromQueue("f1");
    });

    expect(screen.queryByTestId("queue-folder-row")).toBeNull();
    expect(screen.queryByRole("button", { name: en.queue.back })).toBeNull();
    expect(screen.getByText("Song loose")).toBeTruthy();
    expect(screen.getAllByTestId("queue-row")).toHaveLength(1);
  });

  it("regression: search theo tên folder đang hiển thị ('album f1') → 1 folder row count 3, loose ẩn; drill-down vẫn đủ members", () => {
    seedFolderQueue();
    renderPanel();

    fireEvent.change(screen.getByPlaceholderText(en.queue.search_placeholder), {
      target: { value: "album f1" },
    });

    const folderRows = screen.getAllByTestId("queue-folder-row");
    expect(folderRows).toHaveLength(1);
    expect(folderRows[0]?.textContent).toContain("Album F1");
    expect(folderRows[0]?.textContent).toContain("3 items");
    expect(screen.queryByText("Song loose")).toBeNull();
    expect(screen.queryByText(en.queue.no_results)).toBeNull();

    openFolderRow();

    expect(screen.getAllByTestId("queue-row")).toHaveLength(3);
    expect(screen.queryByText(en.queue.no_results)).toBeNull();
  });

  it("regression: re-add lại đúng folder cũ sau khi xoá hết member → vẫn ở root, không tự drill-down", () => {
    seedFolderQueue();
    renderPanel();
    openFolderRow();
    expect(screen.getAllByTestId("queue-row")).toHaveLength(3);

    act(() => {
      removeTracksByFolderFromQueue("f1");
    });
    expect(screen.queryByRole("button", { name: en.queue.back })).toBeNull();

    act(() => {
      usePlayerStore.setState({
        playbackQueue: [F1A, LOOSE],
        originalQueue: [F1A, LOOSE],
      });
    });

    expect(screen.queryByRole("button", { name: en.queue.back })).toBeNull();
    expect(screen.getAllByTestId("queue-folder-row")).toHaveLength(1);
    expect(screen.getByText("Song loose")).toBeTruthy();
  });

  it("search trong folder view lọc children đúng", () => {
    seedFolderQueue();
    renderPanel();
    openFolderRow();

    fireEvent.change(screen.getByPlaceholderText(en.queue.search_placeholder), {
      target: { value: "f1b" },
    });

    expect(screen.getAllByTestId("queue-row")).toHaveLength(1);
    expect(screen.getByText("Song f1b")).toBeTruthy();
    expect(screen.queryByText("Song f1a")).toBeNull();
  });

  it("đóng rồi mở lại panel → luôn về root view", () => {
    seedFolderQueue();
    const { props, view } = renderPanel(true);
    openFolderRow();
    expect(screen.getAllByTestId("queue-row")).toHaveLength(3);

    view.rerender(<QueuePanel {...props} open={false} />);
    view.rerender(<QueuePanel {...props} open={true} />);

    expect(screen.getAllByTestId("queue-folder-row")).toHaveLength(1);
    expect(screen.getAllByTestId("queue-row")).toHaveLength(1);
    expect(screen.getByText("Song loose")).toBeTruthy();
  });

  function openFolderRow(): void {
    // The card is the activation target (row root is layout-only).
    fireEvent.click(
      screen.getByTestId("queue-folder-row").firstElementChild as HTMLElement,
    );
  }

  function openFolderMenu(): void {
    const trigger = screen
      .getByTestId("queue-folder-row")
      .querySelector('[aria-haspopup="menu"]');
    expect(trigger).not.toBeNull();
    fireEvent.click(trigger as HTMLElement);
  }

  function openMenuButtonNames(): string[] {
    const menu = document.body.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    return within(menu as HTMLElement)
      .getAllByRole("menuitem")
      .map((b) => b.textContent?.trim() ?? "");
  }

  it("folder row có menu: mở thấy đúng Navigate + Copy link + Remove Folder from Queue, không mở drill-down", () => {
    seedFolderQueue();
    renderPanel();

    openFolderMenu();

    // Root view stays: no drill-down (no back button, no child rows).
    expect(screen.queryByRole("button", { name: en.queue.back })).toBeNull();
    expect(screen.queryByText("Song f1a")).toBeNull();
    expect(screen.getByTestId("queue-folder-row")).toBeTruthy();
    // Exactly the 3 folder actions — no download/playlist/remove-single leak.
    expect(openMenuButtonNames()).toEqual([
      en.menu.navigate,
      en.menu.copy_link,
      en.queue.remove_folder,
    ]);
  });

  it("mở menu folder → focus vào menuitem đầu tiên (P2-08-1)", () => {
    seedFolderQueue();
    renderPanel();

    openFolderMenu();

    const menu = document.body.querySelector('[role="menu"]') as HTMLElement;
    const items = within(menu).getAllByRole("menuitem");
    expect(document.activeElement).toBe(items[0]);
  });

  it("click Remove Folder from Queue → cả group rời queue, ở lại root, không drill-down", () => {
    seedFolderQueue();
    renderPanel();

    openFolderMenu();
    fireEvent.click(
      screen.getByRole("menuitem", { name: en.queue.remove_folder }),
    );

    const state = usePlayerStore.getState();
    expect(state.playbackQueue).toEqual([LOOSE]);
    expect(state.originalQueue).toEqual([LOOSE]);

    expect(screen.queryByTestId("queue-folder-row")).toBeNull();
    expect(screen.queryByRole("button", { name: en.queue.back })).toBeNull();
    expect(screen.getByText("Song loose")).toBeTruthy();
    expect(screen.getAllByTestId("queue-row")).toHaveLength(1);
  });

  it("click Navigate → locate-file CHỈ { fileId: 'f1' }, không mở drill-down", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    try {
      seedFolderQueue();
      renderPanel();

      openFolderMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: en.menu.navigate }));

      expect(spy).toHaveBeenCalledTimes(1);
      const [event] = spy.mock.calls[0] as [CustomEvent];
      expect(event.detail).toEqual({ fileId: "f1" });

      expect(screen.getAllByTestId("queue-folder-row")).toHaveLength(1);
      expect(screen.queryByRole("button", { name: en.queue.back })).toBeNull();
      expect(screen.queryByText("Song f1a")).toBeNull();
    } finally {
      window.removeEventListener("locate-file", spy);
    }
  });

  it("selectionMode → folder row KHÔNG render menu", () => {
    seedFolderQueue();
    renderPanel();

    fireEvent.click(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    );

    const folderRow = screen.getByTestId("queue-folder-row");
    expect(folderRow.querySelector('[aria-haspopup="menu"]')).toBeNull();
  });

  it("regression: menu track row giữ nguyên items cũ, không lộ remove_folder", () => {
    renderPanel();
    fireEvent.click(within(rowFor("Song t1")).getByRole("button"));

    expect(openMenuButtonNames()).toEqual([
      en.menu.download_song,
      en.menu.copy_link,
      en.menu.navigate,
      en.queue.remove_from_queue,
      en.menu.add_to_playlist,
    ]);
    // Add to Playlist is the submenu toggle: a parent menuitem since P2-09a-1.
    expect(
      screen.getByRole("menuitem", { name: en.menu.add_to_playlist }),
    ).toBeTruthy();
  });
});

describe("QueuePanel selection scope + prune + focus restore (UQS-1/UQS-3/QST-2)", () => {
  const F1A = makeTrack("f1a", {
    folderGroupId: "f1",
    folderGroupName: "Album F1",
  });
  const F1B = makeTrack("f1b", {
    folderGroupId: "f1",
    folderGroupName: "Album F1",
  });
  const F1C = makeTrack("f1c", {
    folderGroupId: "f1",
    folderGroupName: "Album F1",
  });
  const LOOSE = makeTrack("loose");

  function seedFolderQueue(): void {
    usePlayerStore.setState({
      playbackQueue: [F1A, F1B, LOOSE, F1C],
      originalQueue: [F1A, F1B, LOOSE, F1C],
      currentTrack: null,
      playMode: "normal",
    });
  }

  function enterSelectionMode(): void {
    fireEvent.click(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    );
  }

  function clickSelectAll(): void {
    fireEvent.click(screen.getByRole("button", { name: en.queue.select_all }));
  }

  function setSearch(value: string): void {
    fireEvent.change(screen.getByPlaceholderText(en.queue.search_placeholder), {
      target: { value },
    });
  }

  function checkboxFor(title: string): HTMLInputElement {
    return within(rowFor(title)).getByRole("checkbox");
  }

  it("UQS-1 root view (folder collapsed): Select all chỉ chọn row đang hiện (LOOSE), member ẩn không bị xoá", () => {
    seedFolderQueue();
    renderPanel();
    enterSelectionMode();

    // Folder collapsed → the 3 members render no checkbox, only LOOSE does.
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);

    clickSelectAll();
    expect(screen.getByText("1 selected")).toBeTruthy();
    expect(checkboxFor("Song loose").checked).toBe(true);

    fireEvent.click(screen.getByTestId("queue-remove-selected"));

    // Only the visible entry is gone; the collapsed folder keeps all members.
    expect(usePlayerStore.getState().playbackQueue).toEqual([F1A, F1B, F1C]);
    const folderRow = screen.getByTestId("queue-folder-row");
    expect(folderRow.textContent).toContain("3 items");
    expect(screen.queryByText("Song loose")).toBeNull();
  });

  it("UQS-1 search filtered: Select all chỉ chọn kết quả đang hiện, entry bị lọc không bị xoá", () => {
    renderPanel();
    setSearch("t1");
    enterSelectionMode();

    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    clickSelectAll();
    expect(screen.getByText("1 selected")).toBeTruthy();

    fireEvent.click(screen.getByTestId("queue-remove-selected"));

    expect(usePlayerStore.getState().playbackQueue).toEqual([T2, T3]);
  });

  it("UQS-1 drill-down folder: Select all chọn đủ 3 member đang hiện; Remove xoá folder, giữ loose", () => {
    seedFolderQueue();
    renderPanel();
    fireEvent.click(
      screen.getByTestId("queue-folder-row").firstElementChild as HTMLElement,
    );
    enterSelectionMode();
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);

    clickSelectAll();
    expect(screen.getByText("3 selected")).toBeTruthy();

    fireEvent.click(screen.getByTestId("queue-remove-selected"));

    expect(usePlayerStore.getState().playbackQueue).toEqual([LOOSE]);
    expect(screen.queryByTestId("queue-folder-row")).toBeNull();
    expect(screen.getByText("Song loose")).toBeTruthy();
  });

  it("UQS-1 indicator theo scope visible: partial → Select all; đủ → Unselect all; bấm lại → 0 selected", () => {
    renderPanel();
    enterSelectionMode();

    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    fireEvent.click(checkboxes[0] as HTMLElement);
    expect(
      screen.getByRole("button", { name: en.queue.select_all }),
    ).toBeTruthy();

    clickSelectAll();
    expect(screen.getByText("2 selected")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.queue.unselect_all }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: en.queue.unselect_all }),
    );
    expect(screen.getByText("0 selected")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.queue.select_all }),
    ).toBeTruthy();
    for (const checkbox of screen.getAllByRole("checkbox")) {
      expect((checkbox as HTMLInputElement).checked).toBe(false);
    }
  });

  it("UQS-1 selection ẩn được giữ nguyên khi toggle select-all ở view khác", () => {
    renderPanel();

    setSearch("t1");
    enterSelectionMode();
    clickSelectAll();
    expect(screen.getByText("1 selected")).toBeTruthy();

    // Clear the filter: visible T1 + T3, so "Select all" adds T3 only.
    setSearch("");
    expect(
      screen.getByRole("button", { name: en.queue.select_all }),
    ).toBeTruthy();
    clickSelectAll();
    expect(screen.getByText("2 selected")).toBeTruthy();

    // Narrow again: every VISIBLE row is selected → toggle reads "Unselect all".
    setSearch("t1");
    expect(
      screen.getByRole("button", { name: en.queue.unselect_all }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: en.queue.unselect_all }),
    );

    // Only the visible key (T1) is dropped; the filtered-out T3 stays selected.
    expect(screen.getByText("1 selected")).toBeTruthy();
    setSearch("");
    expect(checkboxFor("Song t1").checked).toBe(false);
    expect(checkboxFor("Song t3").checked).toBe(true);
  });

  it("UQS-3 auto-advance khi đang selection: entry vừa thành current bị prune, Remove không xoá nhầm", () => {
    const A = makeTrack("a");
    const B = makeTrack("b");
    usePlayerStore.setState({
      playbackQueue: [A, B],
      originalQueue: [A, B],
      currentTrack: A,
      playMode: "normal",
    });
    renderPanel();
    enterSelectionMode();

    fireEvent.click(screen.getByRole("checkbox")); // B
    expect(screen.getByText("1 selected")).toBeTruthy();

    act(() => {
      usePlayerStore.setState({ currentTrack: B });
    });

    // B is current now → its checkbox is gone, the stale key is pruned and
    // Remove cannot delete anything (disabled).
    expect(screen.queryAllByRole("checkbox")).toHaveLength(1);
    expect(screen.getByText("0 selected")).toBeTruthy();
    fireEvent.click(screen.getByTestId("queue-remove-selected"));
    expect(usePlayerStore.getState().playbackQueue).toEqual([A, B]);
  });

  it("QST-2 thoát selection mode (toolbar unmount) → focus về nút toggle selection", () => {
    renderPanel();
    const toggle = screen.getByRole("button", {
      name: en.queue.select_multiple,
    });
    enterSelectionMode();

    const exit = screen.getByRole("button", { name: en.queue.exit_selection });
    exit.focus();
    expect(document.activeElement).toBe(exit);

    fireEvent.click(exit);

    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });
});

describe("QueuePanel live regions (WCAG 4.1.3)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("search announce số kết quả sau debounce 400ms vào vùng role=status sr-only", () => {
    renderPanel();

    const status = screen.getByTestId("queue-search-status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("aria-atomic")).toBe("true");
    expect(status.className).toContain("sr-only");
    expect(status.textContent).toBe("");

    fireEvent.change(screen.getByPlaceholderText(en.queue.search_placeholder), {
      target: { value: "t1" },
    });
    // Debounce chưa hết → không announce từng ký tự.
    expect(status.textContent).toBe("");

    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(status.textContent).toBe("1 result");
  });

  it("search không khớp → announce no_results sau debounce", () => {
    renderPanel();

    fireEvent.change(screen.getByPlaceholderText(en.queue.search_placeholder), {
      target: { value: "zzz" },
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(screen.getByTestId("queue-search-status").textContent).toBe(
      en.queue.no_results,
    );
  });

  it("count selected trong toolbar là role=status aria-atomic, text đổi theo toggle", () => {
    renderPanel();
    fireEvent.click(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    );

    const toolbar = screen.getByTestId("queue-selection-toolbar");
    const count = within(toolbar).getByRole("status");
    expect(count.getAttribute("aria-atomic")).toBe("true");
    expect(count.textContent).toBe("0 selected");

    fireEvent.click(screen.getByRole("checkbox", { name: "Song t1" }));
    expect(within(toolbar).getByRole("status").textContent).toBe("1 selected");
  });
});

// Slice 3 — Explorer gestures on the queue rows. The playing row is not a
// control (unchanged), so it never appears in a range: the range is computed
// over the visible track rows only.
describe("QueuePanel Explorer Shift/Ctrl selection", () => {
  const A = makeTrack("a");
  const B = makeTrack("b");
  const C = makeTrack("c");
  const D = makeTrack("d");
  const E = makeTrack("e");
  const ALL = [A, B, C, D, E];

  function seedRangeQueue(current: Track | null): void {
    usePlayerStore.setState({
      playbackQueue: ALL,
      originalQueue: ALL,
      currentTrack: current,
      playMode: "normal",
    });
  }

  function checkboxFor(title: string): HTMLInputElement {
    return within(rowFor(title)).getByRole("checkbox");
  }

  function clickRow(
    title: string,
    init: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {},
  ): void {
    fireEvent.click(screen.getByText(title), init);
  }

  function enterSelectionMode(): void {
    fireEvent.click(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    );
  }

  function checkedTitles(): string[] {
    return ["Song a", "Song b", "Song c", "Song d", "Song e"].filter(
      (title) => {
        const box = screen.queryByRole("checkbox", { name: title });
        return box !== null && (box as HTMLInputElement).checked;
      },
    );
  }

  beforeEach(() => {
    seedRangeQueue(null);
  });

  it("outside selection mode a plain row click still selects/plays the track", () => {
    const { props } = renderPanel();

    clickRow("Song c");

    expect(props.onSelectTrack).toHaveBeenCalledWith(C);
  });

  it("outside selection mode Ctrl+click enters selection mode with only that row and does not play", () => {
    const { props } = renderPanel();

    clickRow("Song b", { ctrlKey: true });

    expect(props.onSelectTrack).not.toHaveBeenCalled();
    expect(checkedTitles()).toEqual(["Song b"]);
    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
  });

  it("outside selection mode Shift+click enters selection mode with only that row", () => {
    const { props } = renderPanel();

    clickRow("Song d", { shiftKey: true });

    expect(props.onSelectTrack).not.toHaveBeenCalled();
    expect(checkedTitles()).toEqual(["Song d"]);
  });

  it("inside selection mode a plain row click replaces the selection with that row", () => {
    renderPanel();
    enterSelectionMode();

    clickRow("Song a");
    clickRow("Song c");

    expect(checkedTitles()).toEqual(["Song c"]);
  });

  it("inside selection mode Ctrl+click toggles one row and keeps the others", () => {
    renderPanel();
    enterSelectionMode();
    clickRow("Song a");

    clickRow("Song c", { ctrlKey: true });
    expect(checkedTitles()).toEqual(["Song a", "Song c"]);

    clickRow("Song c", { ctrlKey: true });
    expect(checkedTitles()).toEqual(["Song a"]);
  });

  it("Shift+click spans the forward range and a second Shift recomputes from the same anchor", () => {
    renderPanel();
    enterSelectionMode();
    clickRow("Song a");

    clickRow("Song d", { shiftKey: true });
    expect(checkedTitles()).toEqual(["Song a", "Song b", "Song c", "Song d"]);

    clickRow("Song b", { shiftKey: true });
    expect(checkedTitles()).toEqual(["Song a", "Song b"]);
  });

  it("Shift+click spans a backward range when the anchor sits below the clicked row", () => {
    renderPanel();
    enterSelectionMode();
    clickRow("Song d");

    clickRow("Song b", { shiftKey: true });

    expect(checkedTitles()).toEqual(["Song b", "Song c", "Song d"]);
  });

  it("Ctrl+Shift+click adds the range and keeps rows outside it selected", () => {
    renderPanel();
    enterSelectionMode();
    clickRow("Song c");
    clickRow("Song d", { shiftKey: true }); // {c,d}, anchor c
    clickRow("Song a", { ctrlKey: true }); // {a,c,d}, anchor a

    clickRow("Song b", { ctrlKey: true, shiftKey: true });

    expect(checkedTitles()).toEqual(["Song a", "Song b", "Song c", "Song d"]);
    expect(checkboxFor("Song e").checked).toBe(false);
  });

  it("the playing row stays unselectable and is excluded from a range that spans it", () => {
    seedRangeQueue(C);
    renderPanel();
    enterSelectionMode();

    // The current row renders no checkbox at all.
    expect(screen.getAllByRole("checkbox")).toHaveLength(4);

    fireEvent.click(checkboxFor("Song a"));
    clickRow("Song e", { shiftKey: true });

    expect(screen.getByText("4 selected")).toBeTruthy();
    expect(checkedTitles()).toEqual(["Song a", "Song b", "Song d", "Song e"]);

    // A click on the playing row keeps being a no-op.
    clickRow("Song c", { ctrlKey: true });
    expect(screen.getByText("4 selected")).toBeTruthy();
  });

  it("Shift+mousedown cancels the text-selection default", () => {
    renderPanel();

    expect(
      fireEvent.mouseDown(screen.getByText("Song b"), { shiftKey: true }),
    ).toBe(false);
    expect(fireEvent.mouseDown(screen.getByText("Song b"))).toBe(true);
  });

  // Bug regression: entering selection mode with the toolbar + ticking a row
  // must anchor that row, or the first Shift+click degrades to single select.
  it("checkbox entry anchors the ticked row: Shift+click then spans A..E", () => {
    renderPanel();
    enterSelectionMode();

    fireEvent.click(checkboxFor("Song a"));
    clickRow("Song e", { shiftKey: true });

    expect(checkedTitles()).toEqual([
      "Song a",
      "Song b",
      "Song c",
      "Song d",
      "Song e",
    ]);
  });

  it("queue change prunes the selection and clears a dead anchor (next Shift degrades to one row)", () => {
    renderPanel();
    enterSelectionMode();
    fireEvent.click(checkboxFor("Song a"));

    act(() => {
      usePlayerStore.setState({
        playbackQueue: [B, C, D, E],
        originalQueue: [B, C, D, E],
        currentTrack: null,
      });
    });

    expect(screen.getByText("0 selected")).toBeTruthy();

    clickRow("Song e", { shiftKey: true });

    expect(checkedTitles()).toEqual(["Song e"]);
  });
});

// Slice 2 — Ctrl/Cmd+A selects all selectable rows of the queue's current
// view (search + folder scope), never the playing track, idempotently.
describe("QueuePanel Ctrl+A select all (Slice 2)", () => {
  const A = makeTrack("a");
  const B = makeTrack("b");
  const C = makeTrack("c");
  const D = makeTrack("d");
  const E = makeTrack("e");
  const FIVE = [A, B, C, D, E];

  const F1A = makeTrack("f1a", {
    folderGroupId: "f1",
    folderGroupName: "Album F1",
  });
  const F1B = makeTrack("f1b", {
    folderGroupId: "f1",
    folderGroupName: "Album F1",
  });
  const F1C = makeTrack("f1c", {
    folderGroupId: "f1",
    folderGroupName: "Album F1",
  });
  const LOOSE = makeTrack("loose");

  function seedFive(current: Track | null = null): void {
    usePlayerStore.setState({
      playbackQueue: FIVE,
      originalQueue: FIVE,
      currentTrack: current,
      playMode: "normal",
    });
  }

  function seedFolderQueue(): void {
    usePlayerStore.setState({
      playbackQueue: [F1A, F1B, LOOSE, F1C],
      originalQueue: [F1A, F1B, LOOSE, F1C],
      currentTrack: null,
      playMode: "normal",
    });
  }

  function focusGrid(): HTMLElement {
    const grid = screen.getByRole("grid");
    act(() => {
      grid.focus();
    });
    expect(document.activeElement).toBe(grid);
    return grid;
  }

  function pressCtrlA(target: Element): boolean {
    return fireEvent.keyDown(target, { key: "a", ctrlKey: true });
  }

  function enterSelectionMode(): void {
    fireEvent.click(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    );
  }

  function checkboxFor(title: string): HTMLInputElement {
    return within(rowFor(title)).getByRole("checkbox");
  }

  function setSearch(value: string): void {
    fireEvent.change(screen.getByPlaceholderText(en.queue.search_placeholder), {
      target: { value },
    });
  }

  function checkedTitles(titles: string[]): string[] {
    return titles.filter((title) => {
      const box = screen.queryByRole("checkbox", { name: title });
      return box !== null && (box as HTMLInputElement).checked;
    });
  }

  it("Ctrl+A trong panel chọn toàn bộ row không phải current, vào selection mode, anchor = row đầu", () => {
    usePlayerStore.setState({
      playbackQueue: FIVE,
      originalQueue: FIVE,
      currentTrack: C,
      playMode: "normal",
    });
    renderPanel();
    const grid = focusGrid();

    expect(pressCtrlA(grid)).toBe(false);

    expect(screen.getByTestId("queue-selection-toolbar")).toBeTruthy();
    expect(screen.getByText("4 selected")).toBeTruthy();
    expect(screen.getByRole("grid").getAttribute("aria-multiselectable")).toBe(
      "true",
    );
    for (const title of ["Song a", "Song b", "Song d", "Song e"]) {
      expect(checkboxFor(title).checked).toBe(true);
    }
    // The playing row renders no checkbox and is never selected.
    expect(screen.queryByRole("checkbox", { name: "Song c" })).toBeNull();

    // Anchor is the first selectable row (Song a, index 0): Shift+click d
    // spans [a, b, d] in display order (c is absent).
    fireEvent.click(screen.getByText("Song d"), { shiftKey: true });
    expect(
      checkedTitles(["Song a", "Song b", "Song c", "Song d", "Song e"]),
    ).toEqual(["Song a", "Song b", "Song d"]);
  });

  it("list dài virtualized chỉ render một phần vẫn chọn đủ toàn bộ selectableItems", () => {
    const tracks = Array.from({ length: 25 }, (_, index) =>
      makeTrack(`v${String(index)}`),
    );
    const current = tracks[10] as Track;
    usePlayerStore.setState({
      playbackQueue: tracks,
      originalQueue: tracks,
      currentTrack: current,
      playMode: "normal",
    });
    virtualRenderLimit.count = 3;
    renderPanel();

    expect(screen.getAllByTestId("queue-row").length).toBeLessThanOrEqual(3);
    const grid = focusGrid();

    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.getByText("24 selected")).toBeTruthy();

    fireEvent.click(screen.getByTestId("queue-remove-selected"));
    expect(usePlayerStore.getState().playbackQueue).toEqual([current]);
  });

  it("search filter: Ctrl+A chỉ chọn scope đang hiện, hidden selection ngoài scope giữ nguyên", () => {
    renderPanel(); // T1, T2 (current), T3

    setSearch("t1");
    const grid = focusGrid();
    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.getByText("1 selected")).toBeTruthy();
    expect(checkboxFor("Song t1").checked).toBe(true);

    // Narrow to t3: T1 becomes a hidden selection and must survive.
    setSearch("t3");
    focusGrid();
    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.getByText("2 selected")).toBeTruthy();
    expect(checkboxFor("Song t3").checked).toBe(true);

    setSearch("");
    expect(checkboxFor("Song t1").checked).toBe(true);
    expect(checkboxFor("Song t3").checked).toBe(true);
    expect(screen.queryByRole("checkbox", { name: "Song t2" })).toBeNull();
  });

  it("folder collapsed: Ctrl+A chỉ chọn track root đang hiện; drill-down: chỉ member trong folder", () => {
    seedFolderQueue();
    renderPanel();

    const grid = focusGrid();
    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.getByText("1 selected")).toBeTruthy();
    expect(checkboxFor("Song loose").checked).toBe(true);

    // Clear the root selection so the drill-down assertion isolates the
    // folder scope (hidden-selection retention is covered by the search test).
    fireEvent.click(checkboxFor("Song loose"));
    expect(screen.getByText("0 selected")).toBeTruthy();

    fireEvent.click(
      screen.getByTestId("queue-folder-row").firstElementChild as HTMLElement,
    );
    focusGrid();
    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.getByText("3 selected")).toBeTruthy();
    for (const title of ["Song f1a", "Song f1b", "Song f1c"]) {
      expect(checkboxFor(title).checked).toBe(true);
    }

    fireEvent.click(screen.getByTestId("queue-remove-selected"));
    expect(usePlayerStore.getState().playbackQueue).toEqual([LOOSE]);
  });

  it("Ctrl+A idempotent: lần 2 không clear; bỏ chọn 1 row rồi Ctrl+A chọn lại đủ", () => {
    seedFive();
    renderPanel();
    const grid = focusGrid();

    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.getByText("5 selected")).toBeTruthy();

    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.getByText("5 selected")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.queue.unselect_all }),
    ).toBeTruthy();
    for (const title of ["Song a", "Song b", "Song c", "Song d", "Song e"]) {
      expect(checkboxFor(title).checked).toBe(true);
    }

    fireEvent.click(checkboxFor("Song c"));
    expect(screen.getByText("4 selected")).toBeTruthy();

    focusGrid();
    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.getByText("5 selected")).toBeTruthy();
    expect(checkboxFor("Song c").checked).toBe(true);
  });

  it("sau Ctrl+A anchor = row đầu: Shift+click tạo range [đầu..k], Ctrl+click toggle + dời anchor", () => {
    seedFive();
    renderPanel();
    const grid = focusGrid();
    expect(pressCtrlA(grid)).toBe(false);

    fireEvent.click(screen.getByText("Song c"), { shiftKey: true });
    expect(
      checkedTitles(["Song a", "Song b", "Song c", "Song d", "Song e"]),
    ).toEqual(["Song a", "Song b", "Song c"]);

    // Anchor still Song a → another Shift recomputes from the first row.
    fireEvent.click(screen.getByText("Song b"), { shiftKey: true });
    expect(
      checkedTitles(["Song a", "Song b", "Song c", "Song d", "Song e"]),
    ).toEqual(["Song a", "Song b"]);

    // Ctrl+click toggles Song e in and moves the anchor to Song e.
    fireEvent.click(screen.getByText("Song e"), { ctrlKey: true });
    expect(
      checkedTitles(["Song a", "Song b", "Song c", "Song d", "Song e"]),
    ).toEqual(["Song a", "Song b", "Song e"]);

    // Shift+click Song d now spans [d..e] from the moved anchor.
    fireEvent.click(screen.getByText("Song d"), { shiftKey: true });
    expect(
      checkedTitles(["Song a", "Song b", "Song c", "Song d", "Song e"]),
    ).toEqual(["Song d", "Song e"]);
  });

  it("panel đóng (open=false): Ctrl+A không xử lý, không đổi selection", () => {
    const { props, view } = renderPanel(true);
    const grid = focusGrid();

    view.rerender(<QueuePanel {...props} open={false} />);
    act(() => {
      grid.focus();
    });

    expect(fireEvent.keyDown(grid, { key: "a", ctrlKey: true })).toBe(true);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("panel mở nhưng focus ngoài panel: Queue không xử lý (không preventDefault, không đổi selection)", () => {
    renderPanel();
    enterSelectionMode();
    fireEvent.click(checkboxFor("Song t1"));
    expect(screen.getByText("1 selected")).toBeTruthy();

    const outside = document.createElement("button");
    document.body.appendChild(outside);
    try {
      outside.focus();
      expect(document.activeElement).toBe(outside);

      expect(fireEvent.keyDown(outside, { key: "a", ctrlKey: true })).toBe(
        true,
      );
      expect(screen.getByText("1 selected")).toBeTruthy();
      expect(checkboxFor("Song t3").checked).toBe(false);
    } finally {
      outside.remove();
    }
  });

  it("focus QueueSearchInput: Ctrl+A không preventDefault, selection giữ nguyên", () => {
    renderPanel();
    enterSelectionMode();
    fireEvent.click(checkboxFor("Song t1"));

    const input = screen.getByPlaceholderText(en.queue.search_placeholder);
    act(() => {
      input.focus();
    });
    expect(document.activeElement).toBe(input);

    expect(fireEvent.keyDown(input, { key: "a", ctrlKey: true })).toBe(true);
    expect(screen.getByText("1 selected")).toBeTruthy();
    expect(checkboxFor("Song t3").checked).toBe(false);
  });

  it("focus checkbox (non-text input): Ctrl+A vẫn select all", () => {
    renderPanel();
    enterSelectionMode();
    const box = checkboxFor("Song t1");
    act(() => {
      box.focus();
    });
    expect(document.activeElement).toBe(box);

    expect(fireEvent.keyDown(box, { key: "a", ctrlKey: true })).toBe(false);
    expect(screen.getByText("2 selected")).toBeTruthy();
    expect(checkboxFor("Song t1").checked).toBe(true);
    expect(checkboxFor("Song t3").checked).toBe(true);
  });

  it("menu overlay đang mở: Ctrl+A không xử lý dù focus nằm trong panel", () => {
    renderPanel();
    fireEvent.click(within(rowFor("Song t1")).getByRole("button"));
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

    const grid = focusGrid();

    expect(fireEvent.keyDown(grid, { key: "a", ctrlKey: true })).toBe(true);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("chỉ còn current track (không selectable item): Ctrl+A no-op, không vào selection mode", () => {
    usePlayerStore.setState({
      playbackQueue: [T2],
      originalQueue: [T2],
      currentTrack: T2,
      playMode: "normal",
    });
    renderPanel();
    const grid = focusGrid();

    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(
      screen.getByRole("grid").getAttribute("aria-multiselectable"),
    ).toBeNull();
  });

  it("queue rỗng: Ctrl+A no-op, không vào selection mode", () => {
    usePlayerStore.setState({
      playbackQueue: [],
      originalQueue: [],
      currentTrack: null,
      playMode: "normal",
    });
    renderPanel();
    const grid = focusGrid();

    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(
      screen.getByRole("grid").getAttribute("aria-multiselectable"),
    ).toBeNull();
  });

  it("scope không còn selectable item: Ctrl+A no-op, giữ selection + anchor cũ", () => {
    renderPanel(); // T1, T2 (current), T3
    enterSelectionMode();
    fireEvent.click(checkboxFor("Song t1"));
    expect(screen.getByText("1 selected")).toBeTruthy();

    setSearch("zzz");
    const grid = focusGrid();
    expect(pressCtrlA(grid)).toBe(false);
    expect(screen.getByText("1 selected")).toBeTruthy();

    setSearch("");
    fireEvent.click(screen.getByText("Song t3"), { shiftKey: true });
    expect(checkedTitles(["Song t1", "Song t2", "Song t3"])).toEqual([
      "Song t1",
      "Song t3",
    ]);
  });
});
