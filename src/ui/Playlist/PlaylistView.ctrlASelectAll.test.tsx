// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaylistView } from "./PlaylistView";
import en from "../../locales/en/translation.json";
import { TRACK, FIVE_TRACK_PLAYLIST, renderView } from "./testUtils";
// Resolve keys against the real en resources so assertions read the shipped
// copy instead of hard-coded fallbacks (HomeTab.test convention). The second
// arg (i18next options, e.g. {count}) is deliberately ignored — it must never
// leak into the render tree as a fallback value.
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
  // Stable identity, like the real react-i18next (useTranslation returns a
  // memoized t): PlaylistView's loadPlaylist useCallback depends on t, so a
  // per-render t here would re-run the load effect after every state update
  // and clobber optimistic updates with the fixture.
  const t = (key: string): string => resolveKey(key) ?? key;
  return {
    // Reached transitively through MoreMenu -> pins -> syncSettings -> i18n
    // when the real i18n module initializes; mirrors QueuePanel.test.
    initReactI18next: { type: "3rdParty", init: () => undefined },
    useTranslation: () => ({ t }),
  };
});

vi.mock("lucide-react", () => {
  const icons = [
    // PlaylistView row/header icons
    "Music",
    "Play",
    "X",
    "Trash2",
    "Camera",
    // Shared MoreMenu chrome + PlaylistMenuItems
    "Ellipsis",
    "LoaderCircle",
    "SquareCheckBig",
    "MapPin",
    "ListX",
    // Copy-link row (CopyLinkMenuItem).
    "Link",
    // Queue selection building blocks
    "Check",
    "Square",
    // DownloadToast icons (MoreMenu → DownloadToast).
    "CircleAlert",
    "Info",
    // Arrange mode drag handle
    "GripVertical",
    // Telegram track menu download action
    "Download",
    "Copy",
    "SkipForward",
    "Pin",
    "PinOff",
    // DriveToTelegramDialog icons (MoreMenu -> Telegram dialog).
    "Bookmark",
    "Megaphone",
    "MessageCircle",
    "Users",
  ];
  const Stub = () => null;
  return Object.fromEntries(icons.map((n) => [n, Stub]));
});

const mocks = vi.hoisted(() => ({
  getPlaylistById: vi.fn(),
  removeTrackFromPlaylist: vi.fn(),
  removeTracksFromPlaylist: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  deletePlaylist: vi.fn(),
  updatePlaylist: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
}));

vi.mock("../../utils/playlists", () => ({
  getPlaylistById: mocks.getPlaylistById,
  removeTrackFromPlaylist: mocks.removeTrackFromPlaylist,
  removeTracksFromPlaylist: mocks.removeTracksFromPlaylist,
  getPlaylists: mocks.getPlaylists,
  addTrackToPlaylist: mocks.addTrackToPlaylist,
  deletePlaylist: mocks.deletePlaylist,
  updatePlaylist: mocks.updatePlaylist,
}));
// Real MoreMenu (playlist variant) pulls the move/delete/download hooks; stub
// their Drive/Dexie edges the same way MoreMenu.test does.
vi.mock("../../utils/driveApi", () => ({
  deleteFile: vi.fn(),
  moveFile: vi.fn(),
}));
vi.mock("../../db/db", () => ({
  db: { files: { delete: vi.fn(), update: vi.fn() } },
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
// Marker only (no role="dialog"): lets a test prove the PlaylistView
// isCropperOpen guard independently of the DOM overlay selector.
vi.mock("../components/ImageCropperModal", () => ({
  ImageCropperModal: () => <div data-testid="image-cropper-modal" />,
}));
// Optional render-window cap so a test can simulate virtualization (fewer DOM
// rows than items); Infinity renders everything like before (QueuePanel.test
// convention).
const virtualRenderLimit = vi.hoisted(() => ({
  count: Number.POSITIVE_INFINITY,
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from(
        { length: Math.min(count, virtualRenderLimit.count) },
        (_, i) => ({
          index: i,
          key: i,
          // Mirrors PLAYLIST_ROW_HEIGHT: h-10 (40) + pt-2 (8) + pb-3 (12).
          size: 60,
          start: i * 60,
        }),
      ),
    getTotalSize: () => count * 60,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
  })),
}));
// Slice 3 — Ctrl/Cmd+A selects every track of the current playlist
// (idempotently), anchored on the first displayed row, while the PlaylistView
// owns the chord (not text inputs, not the docked queue pane, not overlays).
describe("PlaylistView Ctrl+A select all (Slice 3)", () => {
  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.removeTracksFromPlaylist.mockResolvedValue(true);
  });

  afterEach(() => {
    virtualRenderLimit.count = Number.POSITIVE_INFINITY;
    cleanup();
    vi.clearAllMocks();
  });

  function row(title: string): HTMLElement {
    const el = screen.getByText(title).closest("div[role='button']");
    if (el === null) throw new Error(`expected row button for ${title}`);
    return el as HTMLElement;
  }

  function checkbox(title: string): HTMLInputElement {
    return screen.getByRole<HTMLInputElement>("checkbox", { name: title });
  }

  function checkedTitles(): string[] {
    return ["Track 1", "Track 2", "Track 3", "Track 4", "Track 5"].filter(
      (title) => checkbox(title).checked,
    );
  }

  function focus(el: HTMLElement): void {
    act(() => {
      el.focus();
    });
    expect(document.activeElement).toBe(el);
  }

  function pressCtrlA(target: Element): boolean {
    return fireEvent.keyDown(target, { key: "a", ctrlKey: true });
  }

  async function renderFive(): Promise<{ onPlay: ReturnType<typeof vi.fn> }> {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    const onPlay = vi.fn();
    render(<PlaylistView playlistId="pl-1" onPlay={onPlay} />);
    await screen.findByText("Track 1");
    return { onPlay };
  }

  it("Ctrl+A chọn toàn bộ tracks, vào selection mode (toolbar hiện) và anchor = row đầu", async () => {
    await renderFive();
    const first = row("Track 1");
    focus(first);

    expect(pressCtrlA(first)).toBe(false);

    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Unselect all" })).not.toBeNull();
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
    // The header play-all button is replaced by the selection toolbar.
    expect(document.querySelector("button.w-14.h-14")).toBeNull();
  });

  it("list dài virtualized chỉ render một phần vẫn chọn đủ mọi track", async () => {
    const tracks = Array.from({ length: 25 }, (_, index) => ({
      ...TRACK,
      id: `v${String(index)}`,
      title: `Song ${String(index)}`,
    }));
    mocks.getPlaylistById.mockResolvedValue({
      ...FIVE_TRACK_PLAYLIST,
      tracks,
    });
    virtualRenderLimit.count = 3;
    renderView();
    await screen.findByText("Song 0");
    expect(document.querySelectorAll("h4").length).toBeLessThanOrEqual(3);

    const firstRow = row("Song 0");
    focus(firstRow);
    expect(pressCtrlA(firstRow)).toBe(false);

    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Unselect all" })).not.toBeNull();
    for (const box of screen.getAllByRole("checkbox")) {
      expect(box).toBeChecked();
    }

    fireEvent.click(screen.getByTestId("queue-remove-selected"));
    await waitFor(() => {
      expect(mocks.removeTracksFromPlaylist).toHaveBeenCalledTimes(1);
    });
    const [playlistId, ids] = mocks.removeTracksFromPlaylist.mock.calls[0] as [
      string,
      string[],
    ];
    expect(playlistId).toBe("pl-1");
    expect(ids).toHaveLength(25);
    expect(ids).toContain("v0");
    expect(ids).toContain("v24");
  });

  it("Ctrl+A idempotent: lần 2 không clear; bỏ chọn 1 row rồi Ctrl+A chọn lại đủ", async () => {
    await renderFive();
    focus(row("Track 1"));
    expect(pressCtrlA(row("Track 1"))).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);

    // Second Ctrl+A: all stays selected and the toolbar still reads Unselect all.
    const box = checkbox("Track 2");
    focus(box);
    expect(pressCtrlA(box)).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
    expect(screen.getByRole("button", { name: "Unselect all" })).not.toBeNull();

    // Uncheck one row, then Ctrl+A restores every row.
    fireEvent.click(checkbox("Track 3"));
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 4",
      "Track 5",
    ]);
    expect(screen.getByRole("button", { name: "Select all" })).not.toBeNull();

    focus(checkbox("Track 2"));
    expect(pressCtrlA(checkbox("Track 2"))).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
    expect(screen.getByRole("button", { name: "Unselect all" })).not.toBeNull();
  });

  it("sau Ctrl+A: Shift+click item k → range [đầu..k]; Ctrl+click toggle + dời anchor", async () => {
    await renderFive();
    focus(row("Track 1"));
    expect(pressCtrlA(row("Track 1"))).toBe(false);

    fireEvent.click(screen.getByText("Track 3"), { shiftKey: true });
    expect(checkedTitles()).toEqual(["Track 1", "Track 2", "Track 3"]);

    // Anchor stayed on Track 1: another Shift recomputes from the first row.
    fireEvent.click(screen.getByText("Track 2"), { shiftKey: true });
    expect(checkedTitles()).toEqual(["Track 1", "Track 2"]);

    // Ctrl+click toggles Track 5 in and moves the anchor to Track 5.
    fireEvent.click(screen.getByText("Track 5"), { ctrlKey: true });
    expect(checkedTitles()).toEqual(["Track 1", "Track 2", "Track 5"]);

    // Shift+click now spans backwards from the moved anchor [4..5].
    fireEvent.click(screen.getByText("Track 4"), { shiftKey: true });
    expect(checkedTitles()).toEqual(["Track 4", "Track 5"]);
  });

  it("focus row (role=button) rồi Ctrl+A vẫn hoạt động", async () => {
    await renderFive();
    const target = row("Track 2");
    focus(target);

    expect(pressCtrlA(target)).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
  });

  it("focus checkbox (non-text input) rồi Ctrl+A vẫn hoạt động", async () => {
    await renderFive();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    const box = checkbox("Track 1");
    focus(box);

    expect(pressCtrlA(box)).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
  });

  it("focus text input/textarea/contenteditable: Ctrl+A không preventDefault, selection giữ nguyên", async () => {
    await renderFive();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(checkbox("Track 1"));

    const input = document.createElement("input");
    input.type = "text";
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    editable.tabIndex = 0;
    const targets: HTMLElement[] = [input, textarea, editable];
    for (const el of targets) document.body.appendChild(el);
    try {
      for (const el of targets) {
        focus(el);
        expect(pressCtrlA(el)).toBe(true);
        expect(checkedTitles()).toEqual(["Track 1"]);
        expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
      }
    } finally {
      for (const el of targets) el.remove();
    }
  });

  it("focus trong queue panel: Playlist không xử lý (không preventDefault, selection giữ nguyên)", async () => {
    await renderFive();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(checkbox("Track 1"));

    const queuePanel = document.createElement("div");
    queuePanel.setAttribute("data-testid", "queue-panel");
    const queueItem = document.createElement("button");
    queueItem.type = "button";
    queuePanel.appendChild(queueItem);
    document.body.appendChild(queuePanel);
    try {
      focus(queueItem);
      expect(pressCtrlA(queueItem)).toBe(true);
      expect(checkedTitles()).toEqual(["Track 1"]);
    } finally {
      queuePanel.remove();
    }
  });

  it("role=menu đang mở: Ctrl+A không xử lý", async () => {
    await renderFive();
    fireEvent.contextMenu(screen.getByText("Track 1"), {
      clientX: 5,
      clientY: 6,
    });
    expect(screen.getByRole("menu")).not.toBeNull();

    const target = row("Track 1");
    focus(target);
    expect(pressCtrlA(target)).toBe(true);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("modal role=dialog aria-modal=true đang mở: Ctrl+A không xử lý", async () => {
    await renderFive();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    try {
      const target = row("Track 1");
      focus(target);
      expect(pressCtrlA(target)).toBe(true);
      expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
      expect(screen.queryByRole("checkbox")).toBeNull();
    } finally {
      dialog.remove();
    }
  });

  it("cropper đang mở (isCropperOpen): Ctrl+A không xử lý", async () => {
    await renderFive();
    const fileInput =
      document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput as HTMLInputElement, {
      target: {
        files: [new File(["cover"], "cover.png", { type: "image/png" })],
      },
    });
    await screen.findByTestId("image-cropper-modal");

    const target = row("Track 1");
    focus(target);
    expect(pressCtrlA(target)).toBe(true);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("arrange mode: Ctrl+A vẫn chọn tất cả (nhất quán checkbox) và giữ arrange mode", async () => {
    await renderFive();
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(checkbox("Track 1"));
    fireEvent.click(screen.getByRole("button", { name: "Arrange" }));
    expect(screen.getByTestId("playlist-arrange-toolbar")).not.toBeNull();

    const target = row("Track 2");
    focus(target);
    expect(pressCtrlA(target)).toBe(false);
    expect(checkedTitles()).toEqual([
      "Track 1",
      "Track 2",
      "Track 3",
      "Track 4",
      "Track 5",
    ]);
    expect(screen.getByTestId("playlist-arrange-toolbar")).not.toBeNull();
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
  });

  it("playlist rỗng: Ctrl+A vẫn consume chord nhưng no-op, không vào selection mode", async () => {
    mocks.getPlaylistById.mockResolvedValue({
      ...FIVE_TRACK_PLAYLIST,
      tracks: [],
    });
    renderView();
    await screen.findByText("This playlist is empty");

    expect(pressCtrlA(document.body)).toBe(false);
    expect(screen.queryByTestId("queue-selection-toolbar")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("This playlist is empty")).not.toBeNull();
  });

  it("unmount gỡ listener: Ctrl+A không còn bị preventDefault", async () => {
    mocks.getPlaylistById.mockResolvedValue(FIVE_TRACK_PLAYLIST);
    const { unmount } = renderView();
    await screen.findByText("Track 1");
    const target = row("Track 1");
    focus(target);
    expect(pressCtrlA(target)).toBe(false);

    unmount();
    expect(pressCtrlA(document.body)).toBe(true);
  });
});