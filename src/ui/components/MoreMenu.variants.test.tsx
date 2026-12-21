// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
  cleanup,
} from "@testing-library/react";
import { MoreMenu } from "./MoreMenu";
import en from "../../locales/en/translation.json";
import { makeTrack, makeDriveItem, makePlaylist, menuEl, openTrigger, menuItemNames } from "./testUtils";

const mocks = vi.hoisted(() => ({
  driveApi: {
    deleteFile: vi.fn(),
    moveFile: vi.fn(),
  },
  db: {
    files: { delete: vi.fn(), update: vi.fn() },
  },
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  emitPlayerUi: vi.fn(),
  pinItem: vi.fn(),
  unpinItem: vi.fn(),
  pinnedIds: new Set<string>(),
}));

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
  return {
    useTranslation: () => ({
      // Mirrors i18next for the call shapes the code uses: a string
      // second arg is a fallback, an object is interpolation options
      // (incl. `count`, which picks the _one/_other plural form).
      // A naive `(key, fallback) => ...` mock returns the options
      // OBJECT for plural keys, which React then tries to render.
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

vi.mock("../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../db/db", () => ({ db: mocks.db }));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: mocks.showSuccessToast,
}));
// The Skip segments rows open the editor through the player-UI bus instead of
// a prop, so the spy is the assertion point for "which scope was requested".
vi.mock("../../player/playerUiBus", () => ({
  emitPlayerUi: mocks.emitPlayerUi,
  onPlayerUi: () => () => undefined,
}));
vi.mock("../../utils/playlists", () => ({
  getPlaylists: mocks.getPlaylists,
  addTrackToPlaylist: mocks.addTrackToPlaylist,
}));
// Pin UI is integration-tested against the real Dexie pin table in
// MoreMenu.pin.test.tsx; here the pin store is a simple in-memory set so the
// menu-row assertions stay synchronous and independent of liveQuery.
vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set(mocks.pinnedIds),
}));
vi.mock("../../utils/pins", () => ({
  pinItem: mocks.pinItem,
  unpinItem: mocks.unpinItem,
}));
vi.mock("../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: ({
    searchModesEnabled,
  }: {
    searchModesEnabled?: boolean;
  }) => (
    <div
      data-testid="move-picker-stub"
      data-search-modes-enabled={String(searchModesEnabled === true)}
    />
  ),
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pinnedIds.clear();
  mocks.pinItem.mockImplementation((id: string) => {
    mocks.pinnedIds.add(id);
    return Promise.resolve(true);
  });
  mocks.unpinItem.mockImplementation((id: string) => {
    mocks.pinnedIds.delete(id);
    return Promise.resolve(true);
  });
  mocks.getPlaylists.mockResolvedValue([]);
  mocks.driveApi.deleteFile.mockResolvedValue({
    id: "track-1",
    name: "My Song",
    mimeType: "audio/mpeg",
    trashed: true,
    isFolder: false,
    parentId: "parent-1",
  });
});

afterEach(() => {
  cleanup();
});

describe("MoreMenu recent variant", () => {
  it("names the trigger button for assistive tech", () => {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
    expect(screen.getByRole("button", { name: "More actions" })).toBeTruthy();
  });

  it("shows exactly 6 curated items (Delete / Download file / Copy link / Pin to top / Add to playlist / Show file location) and no Select Multiple or Move to", () => {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
    openTrigger();
    expect(menuItemNames().sort()).toEqual([
      "Add to playlist",
      "Copy link",
      "Delete",
      "Download file",
      "Pin to top",
      "Show file location",
    ]);
    expect(
      within(menuEl()).queryByRole("menuitem", {
        name: "Select multiple items",
      }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Move to…" }),
    ).toBeNull();
  });

  it("hides Delete when token is missing but keeps track-based items", () => {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
      />,
    );
    openTrigger();
    expect(menuItemNames().sort()).toEqual([
      "Add to playlist",
      "Copy link",
      "Download file",
      "Pin to top",
      "Show file location",
    ]);
  });

  it("hides Delete when driveItem is missing (track-only render) but keeps track-based items", () => {
    render(<MoreMenu variant="recent" track={makeTrack()} token="tok" />);
    openTrigger();
    expect(menuItemNames().sort()).toEqual([
      "Add to playlist",
      "Copy link",
      "Download file",
      "Pin to top",
      "Show file location",
    ]);
  });

  it("dispatches the locate-file CustomEvent with fileId/parentId/parentName on Show file location", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    const onClose = vi.fn();
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
        onClose={onClose}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Show file location" }),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    const firstCall = spy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected event dispatch");
    const detail = (
      firstCall[0] as CustomEvent<{
        fileId: string;
        parentId: string;
        parentName: string;
      }>
    ).detail;
    expect(detail).toEqual({
      fileId: "track-1",
      parentId: "parent-1",
      parentName: "Folder One",
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("opens DeleteConfirmDialog on Delete and runs the delete path on confirm", async () => {
    const onRemoveItem = vi.fn();
    const onClose = vi.fn();
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
        onRemoveItem={onRemoveItem}
        onClose={onClose}
      />,
    );
    openTrigger();
    fireEvent.click(within(menuEl()).getByRole("menuitem", { name: "Delete" }));
    expect(screen.getByText("Move to Trash?")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(mocks.driveApi.deleteFile).toHaveBeenCalledWith("tok", "track-1");
    });
    await waitFor(() => {
      expect(mocks.db.files.delete).toHaveBeenCalledWith([
        "default",
        "track-1",
      ]);
    });
    await waitFor(() => {
      expect(onRemoveItem).toHaveBeenCalledWith("track-1");
    });
    expect(screen.queryByText("Move to Trash?")).toBeNull();
  });

  it("opens DownloadDialog on Download file without crashing", () => {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Download file" }),
    );
    // The dialog's name field is pre-filled with the track name.
    expect(screen.getByRole("textbox")).toHaveValue("My Song - Artist");
  });

  it("opens PlaylistsSubmenu on Add to playlist", () => {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Add to playlist" }),
    );
    expect(screen.getByText("Playlists")).toBeTruthy();
  });
});

describe("MoreMenu playlist variant", () => {
  it("shows exactly 4 curated items (Select Multiple / Show file location / Copy link / Remove from playlist) and no file-management or shared Add to playlist", () => {
    render(<MoreMenu variant="playlist" track={makeTrack()} />);
    openTrigger();
    expect(menuItemNames().sort()).toEqual([
      "Copy link",
      "Remove from playlist",
      "Select multiple items",
      "Show file location",
    ]);
    for (const absent of [
      "Add to playlist",
      "Add to queue",
      "Delete",
      "Download file",
      "Move to…",
    ]) {
      expect(
        within(menuEl()).queryByRole("menuitem", { name: absent }),
      ).toBeNull();
    }
  });

  it("dispatches locate-file with fileId/parentId/parentName on Show file location and closes the menu", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    const onClose = vi.fn();
    render(
      <MoreMenu variant="playlist" track={makeTrack()} onClose={onClose} />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Show file location" }),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    const firstCall = spy.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected event dispatch");
    const detail = (
      firstCall[0] as CustomEvent<{
        fileId: string;
        parentId: string;
        parentName: string;
      }>
    ).detail;
    expect(detail).toEqual({
      fileId: "track-1",
      parentId: "parent-1",
      parentName: "Folder One",
    });
    expect(onClose).toHaveBeenCalled();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("Select multiple items click -> onSelectMultiple + menu closes", () => {
    const onSelectMultiple = vi.fn();
    const onClose = vi.fn();
    render(
      <MoreMenu
        variant="playlist"
        track={makeTrack()}
        onSelectMultiple={onSelectMultiple}
        onClose={onClose}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Select multiple items" }),
    );
    expect(onSelectMultiple).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("Remove from playlist click -> onRemoveFromPlaylist + menu closes", () => {
    const onRemoveFromPlaylist = vi.fn();
    const onClose = vi.fn();
    render(
      <MoreMenu
        variant="playlist"
        track={makeTrack()}
        onRemoveFromPlaylist={onRemoveFromPlaylist}
        onClose={onClose}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Remove from playlist" }),
    );
    expect(onRemoveFromPlaylist).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });
});

describe("MoreMenu sidebarPlaylist variant", () => {
  it("shows exactly Delete / Rename / Pin to top and no track-scoped or Add to playlist items", () => {
    render(<MoreMenu variant="sidebarPlaylist" playlist={makePlaylist()} />);
    openTrigger();
    expect(menuItemNames()).toEqual(["Delete", "Rename", "Pin to top"]);
    for (const absent of [
      "Add to playlist",
      "Add to queue",
      "Download file",
      "Show file location",
      "Move to…",
      "Remove from playlist",
      "Select multiple items",
    ]) {
      expect(
        within(menuEl()).queryByRole("menuitem", { name: absent }),
      ).toBeNull();
    }
  });

  it("shows Unpin from top instead of Pin to top for a pinned playlist", () => {
    render(
      <MoreMenu
        variant="sidebarPlaylist"
        playlist={makePlaylist({ pinned: true })}
      />,
    );
    openTrigger();
    expect(menuItemNames()).toEqual(["Delete", "Rename", "Unpin from top"]);
  });

  it("Delete click -> onDeletePlaylist + menu closes", () => {
    const onDeletePlaylist = vi.fn();
    const onClose = vi.fn();
    render(
      <MoreMenu
        variant="sidebarPlaylist"
        playlist={makePlaylist()}
        onDeletePlaylist={onDeletePlaylist}
        onClose={onClose}
      />,
    );
    openTrigger();
    fireEvent.click(within(menuEl()).getByRole("menuitem", { name: "Delete" }));
    expect(onDeletePlaylist).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });
});

describe("MoreMenu default variant regression (file list)", () => {
  it("keeps the original 6 items (Select Multiple / Add to Queue / Move to / Delete / Download / Add to playlist) plus Skip segments, Copy link and Pin to top", () => {
    render(
      <MoreMenu track={makeTrack()} driveItem={makeDriveItem()} token="tok" />,
    );
    openTrigger();
    expect(menuItemNames().sort()).toEqual([
      "Add to playlist",
      "Add to queue",
      "Copy link",
      "Delete",
      "Download file",
      "Move to…",
      "Pin to top",
      "Select multiple items",
      "Skip segments…",
    ]);
  });

  it('keeps the original items even when variant is explicitly "default"', () => {
    render(
      <MoreMenu
        variant="default"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
    openTrigger();
    expect(menuItemNames().sort()).toEqual([
      "Add to playlist",
      "Add to queue",
      "Copy link",
      "Delete",
      "Download file",
      "Move to…",
      "Pin to top",
      "Select multiple items",
      "Skip segments…",
    ]);
  });
});

describe("MoreMenu Skip segments entry point", () => {
  function skipRow(): HTMLElement {
    return within(menuEl()).getByRole("menuitem", { name: "Skip segments…" });
  }

  it("requests the FILE scope of the clicked drive row", () => {
    render(
      <MoreMenu track={makeTrack()} driveItem={makeDriveItem()} token="tok" />,
    );
    openTrigger();
    fireEvent.click(skipRow());
    expect(mocks.emitPlayerUi).toHaveBeenCalledWith("skip-segments", {
      scope: { kind: "file", trackId: "track-1" },
    });
  });

  it("requests the FOLDER scope for a folder row (inherited by its subtree)", () => {
    render(
      <MoreMenu
        driveItem={makeDriveItem({ id: "folder-9", isFolder: true })}
        token="tok"
      />,
    );
    openTrigger();
    fireEvent.click(skipRow());
    expect(mocks.emitPlayerUi).toHaveBeenCalledWith("skip-segments", {
      scope: { kind: "folder", folderId: "folder-9" },
    });
  });

  it("hides the row when the menu has no drive item (nothing to scope to)", () => {
    render(<MoreMenu track={makeTrack()} />);
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Skip segments…" }),
    ).toBeNull();
  });
});

describe("MoreMenu default variant add-to-queue item", () => {
  it("renders Add to queue when driveItem and token are present", () => {
    render(
      <MoreMenu track={makeTrack()} driveItem={makeDriveItem()} token="tok" />,
    );
    openTrigger();
    const addToQueue = within(menuEl()).getByRole("menuitem", {
      name: "Add to queue",
    });
    expect(addToQueue).toBeTruthy();
    // a11y-2: MoreMenuItem owns the disabled styling; the caller's dead
    // `disabled:` variant classes (never matched without the native attribute)
    // must not come back.
    expect(addToQueue.className).not.toContain("disabled:opacity-50");
    expect(addToQueue.className).not.toContain("disabled:cursor-not-allowed");
  });

  it("hides Add to queue when token is missing", () => {
    render(<MoreMenu track={makeTrack()} driveItem={makeDriveItem()} />);
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Add to queue" }),
    ).toBeNull();
  });
});
