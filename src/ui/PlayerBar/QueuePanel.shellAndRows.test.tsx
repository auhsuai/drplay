// @vitest-environment jsdom
import { makeTrack, T1, T2, T3, renderPanel, rowFor, __hoisted } from "./queuePanelTestUtils";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { QueuePanel } from "./QueuePanel";
import { usePlayerStore } from "../../store/playerStore";
import en from "../../locales/en/translation.json";
const { scrollToIndexSpy } = __hoisted();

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
