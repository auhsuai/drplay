// @vitest-environment jsdom
import { makeTrack, T2, T3, renderPanel, rowFor } from "./queuePanelTestUtils";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import { QueuePanel } from "./QueuePanel";
import { usePlayerStore } from "../../store/playerStore";
import { removeTracksByFolderFromQueue } from "../../store/queueOps";
import en from "../../locales/en/translation.json";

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
