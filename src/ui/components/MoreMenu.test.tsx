// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  renderHook,
  screen,
  fireEvent,
  cleanup,
  waitFor,
  within,
  act,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MoreMenu } from "./MoreMenu";
import { useMenuMove } from "./MoreMenu/useMenuMove";
import { getContextMenuStyle } from "./MoreMenu/menuPositioning";
import en from "../../locales/en/translation.json";
import type { Track } from "../../types";
import type { DriveItem } from "../../types";
import type { Playlist } from "../../utils/playlists";
import { DEBUG_EVENTS } from "../debug/debugEvents";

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

function makeTrack(over: Partial<Track> = {}): Track {
  return {
    id: "track-1",
    title: "My Song",
    artist: "Artist",
    streamUrl: "https://example.com/song",
    size: 1000,
    parentId: "parent-1",
    parentName: "Folder One",
    ...over,
  };
}

function makeDriveItem(over: Partial<DriveItem> = {}): DriveItem {
  return {
    id: "track-1",
    title: "My Song",
    isFolder: false,
    size: 1000,
    trackInfo: makeTrack(),
    ...over,
  };
}

function makePlaylist(over: Partial<Playlist> = {}): Playlist {
  return {
    id: "pl-1",
    userEmail: "u@example.com",
    name: "Chill",
    createdAt: 0,
    tracks: [],
    ...over,
  };
}

function menuEl(): HTMLElement {
  const menu = document.body.querySelector('[role="menu"]');
  expect(menu).not.toBeNull();
  return menu as HTMLElement;
}

function triggerEl(): HTMLButtonElement {
  const trigger = document.querySelector<HTMLButtonElement>(
    '[aria-haspopup="menu"]',
  );
  expect(trigger).not.toBeNull();
  return trigger as HTMLButtonElement;
}

function openTrigger(): void {
  fireEvent.click(triggerEl());
}

function menuItemNames(): string[] {
  return within(menuEl())
    .getAllByRole("menuitem")
    .map((b) => b.textContent?.trim() ?? "");
}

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

describe("MoreMenu Pin to top item", () => {
  const closed = (): boolean =>
    document.body.querySelector('[role="menu"]') === null;

  it("pins a Drive file from the default menu, closes, and shows Unpin on reopen", async () => {
    const onClose = vi.fn();
    render(
      <MoreMenu
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
        onClose={onClose}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Pin to top" }),
    );
    await waitFor(() => {
      expect(mocks.pinItem).toHaveBeenCalledWith("track-1");
    });
    expect(mocks.unpinItem).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(closed()).toBe(true);
    });
    expect(onClose).toHaveBeenCalled();

    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Unpin from top" }),
    );
    await waitFor(() => {
      expect(mocks.unpinItem).toHaveBeenCalledWith("track-1");
    });
    await waitFor(() => {
      expect(closed()).toBe(true);
    });

    openTrigger();
    expect(
      within(menuEl()).getByRole("menuitem", { name: "Pin to top" }),
    ).toBeTruthy();
  });

  it("shows Pin for a Drive folder without token or trackInfo and pins the folder id", async () => {
    render(
      <MoreMenu
        driveItem={makeDriveItem({
          id: "folder-9",
          title: "Folder",
          isFolder: true,
          trackInfo: undefined,
        })}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Pin to top" }),
    );
    await waitFor(() => {
      expect(mocks.pinItem).toHaveBeenCalledWith("folder-9");
    });
    expect(mocks.unpinItem).not.toHaveBeenCalled();
  });

  it("shows Pin/Unpin in the recent variant for files and folders", async () => {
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
      within(menuEl()).getByRole("menuitem", { name: "Pin to top" }),
    );
    await waitFor(() => {
      expect(mocks.pinItem).toHaveBeenCalledWith("track-1");
    });
    await waitFor(() => {
      expect(closed()).toBe(true);
    });

    openTrigger();
    expect(
      within(menuEl()).getByRole("menuitem", { name: "Unpin from top" }),
    ).toBeTruthy();
    cleanup();

    render(
      <MoreMenu
        variant="recent"
        driveItem={makeDriveItem({
          id: "folder-r",
          title: "Folder",
          isFolder: true,
          trackInfo: undefined,
        })}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Pin to top" }),
    );
    await waitFor(() => {
      expect(mocks.pinItem).toHaveBeenCalledWith("folder-r");
    });
  });

  it("does not render Pin when the id is empty/blank, while other rows still render", () => {
    render(
      <MoreMenu
        driveItem={makeDriveItem({ id: "", trackInfo: undefined })}
        token="tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Pin to top" }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Unpin from top" }),
    ).toBeNull();
    expect(
      within(menuEl()).getByRole("menuitem", { name: "Delete" }),
    ).toBeTruthy();
    cleanup();

    render(<MoreMenu track={makeTrack({ id: "   " })} />);
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Pin to top" }),
    ).toBeNull();
    expect(
      within(menuEl()).getByRole("menuitem", { name: "Download file" }),
    ).toBeTruthy();
  });

  it.each(["playlist", "queue", "playerbar"] as const)(
    "never shows the Drive-item Pin row in the %s variant",
    (variant) => {
      mocks.pinnedIds.add("track-1");
      render(
        <MoreMenu
          variant={variant}
          track={makeTrack()}
          driveItem={makeDriveItem()}
          token="tok"
          onRemoveFromPlaylist={vi.fn()}
          onRemoveFromQueue={vi.fn()}
          onToggleQueue={vi.fn()}
        />,
      );
      openTrigger();
      expect(
        within(menuEl()).queryByRole("menuitem", { name: "Pin to top" }),
      ).toBeNull();
      expect(
        within(menuEl()).queryByRole("menuitem", { name: "Unpin from top" }),
      ).toBeNull();
    },
  );

  it("never adds a second Drive-item Pin row to the sidebarPlaylist variant", () => {
    mocks.pinnedIds.add("track-1");
    render(
      <MoreMenu
        variant="sidebarPlaylist"
        playlist={makePlaylist()}
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
    openTrigger();
    expect(menuItemNames()).toEqual(["Delete", "Rename", "Pin to top"]);
  });
});

describe("MoreMenu playerbar variant regression", () => {
  it("keeps the original 2 track items (Download file / Show file location) plus shared Add to playlist and Copy link, no Delete", () => {
    render(<MoreMenu isPlayerBarMode track={makeTrack()} />);
    openTrigger();
    expect(menuItemNames().sort()).toEqual([
      "Add to playlist",
      "Copy link",
      "Download file",
      "Show file location",
      "Skip segments…",
    ]);
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Delete" }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", {
        name: "Select multiple items",
      }),
    ).toBeNull();
  });

  it("requests the PLAYING track's file scope from the playerbar row", () => {
    render(<MoreMenu isPlayerBarMode track={makeTrack()} />);
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Skip segments…" }),
    );
    expect(mocks.emitPlayerUi).toHaveBeenCalledWith("skip-segments", {
      scope: { kind: "file", trackId: "track-1" },
    });
  });

  it("hides Skip segments when the bar has no track", () => {
    render(<MoreMenu isPlayerBarMode />);
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Skip segments…" }),
    ).toBeNull();
  });

  it("still dispatches locate-file with the same detail as before", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    render(<MoreMenu isPlayerBarMode track={makeTrack()} />);
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Show file location" }),
    );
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
  });
});

describe("MoreMenu playerbar queue toggle", () => {
  function queueItem(): HTMLElement {
    return within(menuEl()).getByRole("menuitemcheckbox", {
      name: "Play Queue",
    });
  }

  it("shows the Play Queue row and reflects isQueueOpen through aria-checked", () => {
    const { rerender } = render(
      <MoreMenu
        isPlayerBarMode
        track={makeTrack()}
        isQueueOpen={false}
        onToggleQueue={vi.fn()}
      />,
    );
    openTrigger();
    expect(queueItem().getAttribute("aria-checked")).toBe("false");

    rerender(
      <MoreMenu
        isPlayerBarMode
        track={makeTrack()}
        isQueueOpen
        onToggleQueue={vi.fn()}
      />,
    );
    expect(queueItem().getAttribute("aria-checked")).toBe("true");
  });

  it("calls onToggleQueue exactly once and closes the menu", () => {
    const onToggleQueue = vi.fn();
    render(
      <MoreMenu
        isPlayerBarMode
        track={makeTrack()}
        isQueueOpen={false}
        onToggleQueue={onToggleQueue}
      />,
    );
    openTrigger();
    fireEvent.click(queueItem());

    expect(onToggleQueue).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("renders no Play Queue row when onToggleQueue is absent (other callers unchanged)", () => {
    render(<MoreMenu isPlayerBarMode track={makeTrack()} />);
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitemcheckbox", { name: "Play Queue" }),
    ).toBeNull();
  });

  it("never shows Play Queue in the default variant even when the props are passed", () => {
    render(
      <MoreMenu
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
        isQueueOpen
        onToggleQueue={vi.fn()}
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitemcheckbox", { name: "Play Queue" }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Play Queue" }),
    ).toBeNull();
  });
});

describe("MoreMenu WAI-ARIA roles + keyboard navigation (P2-08)", () => {
  function renderRecent(): void {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
  }

  function menuItems(): HTMLElement[] {
    return within(menuEl()).getAllByRole("menuitem");
  }

  function pressOnActive(key: string): void {
    fireEvent.keyDown(document.activeElement as HTMLElement, { key });
  }

  it("names the menu container and exposes items as buttons with role=menuitem", () => {
    renderRecent();
    openTrigger();
    expect(screen.getByRole("menu", { name: "More actions" })).toBe(menuEl());
    expect(
      within(menuEl())
        .getByRole("menuitem", { name: "Delete" })
        .getAttribute("type"),
    ).toBe("button");
  });

  it("focuses the first enabled menuitem when opened from the trigger", () => {
    renderRecent();
    openTrigger();
    expect(menuItems()[0]).toBe(document.activeElement);
    expect(document.activeElement?.textContent?.trim()).toBe("Delete");
  });

  it("focuses the first enabled menuitem when opened as an anchor context menu", () => {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
        forceOpen
        anchorPoint={{ x: 40, y: 40 }}
      />,
    );
    expect(menuItems()[0]).toBe(document.activeElement);
  });

  it("keeps tabIndex=0 on the active item only (roving tabindex)", () => {
    renderRecent();
    openTrigger();
    const items = menuItems();
    expect(items[0]?.tabIndex).toBe(0);
    expect(items[1]?.tabIndex).toBe(-1);
    expect(items[2]?.tabIndex).toBe(-1);

    pressOnActive("ArrowDown");

    expect(items[0]?.tabIndex).toBe(-1);
    expect(items[1]?.tabIndex).toBe(0);
  });

  it("ArrowDown/ArrowUp wrap around the enabled items", () => {
    renderRecent();
    openTrigger();
    const items = menuItems();

    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[2]);
    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[3]); // Show file location
    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[4]); // Pin to top
    pressOnActive("ArrowDown");
    expect(document.activeElement).toBe(items[5]); // Add to playlist (last)
    pressOnActive("ArrowDown"); // last -> first
    expect(document.activeElement).toBe(items[0]);
    pressOnActive("ArrowUp"); // first -> last
    expect(document.activeElement).toBe(items[5]);
  });

  it("Home/End jump to the first/last enabled item", () => {
    renderRecent();
    openTrigger();
    const items = menuItems();

    pressOnActive("End");
    expect(document.activeElement).toBe(items[5]);
    pressOnActive("Home");
    expect(document.activeElement).toBe(items[0]);
  });

  it("roving skips disabled items (queue variant)", () => {
    render(
      <MoreMenu
        variant="queue"
        track={makeTrack()}
        disableRemoveFromQueue
        onRemoveFromQueue={() => {}}
        onRemoveFolderFromQueue={() => {}}
      />,
    );
    openTrigger();
    const items = menuItems();
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      "Download file",
      "Copy link",
      "Show file location",
      "Remove from Queue",
      "Remove Folder from Queue",
      "Add to playlist",
    ]);
    expect(items[3]?.tabIndex).toBe(-1);
    // P2-08-5: disable is now announced (aria-disabled) instead of the
    // native attribute, which would hide the item from keyboard/SR.
    expect(items[3]?.getAttribute("aria-disabled")).toBe("true");
    expect(items[3]?.hasAttribute("disabled")).toBe(false);

    pressOnActive("ArrowDown"); // -> Copy link
    pressOnActive("ArrowDown"); // -> Show file location
    pressOnActive("ArrowDown"); // skips the disabled entry -> Remove Folder
    expect(document.activeElement).toBe(items[4]);
  });

  it("ArrowDown/ArrowUp on the trigger open the menu and focus first/last item", () => {
    renderRecent();
    const trigger = triggerEl();

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(menuItems()[0]).toBe(document.activeElement);

    pressOnActive("Escape");
    expect(document.body.querySelector('[role="menu"]')).toBeNull();

    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    const items = menuItems();
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it("Enter on the focused item activates it (native button)", async () => {
    const user = userEvent.setup();
    renderRecent();
    openTrigger();
    expect(document.activeElement).toBe(menuItems()[0]);

    await user.keyboard("{Enter}");

    expect(screen.getByText("Move to Trash?")).toBeTruthy();
  });

  it("Space on the focused item activates it (native button)", async () => {
    const user = userEvent.setup();
    renderRecent();
    openTrigger();
    pressOnActive("ArrowDown"); // Download file

    await user.keyboard(" ");

    // The dialog's name field is pre-filled with the track name.
    expect(screen.getByRole("textbox")).toHaveValue("My Song - Artist");
  });

  it("does not hijack arrow keys while typing in the playlists search input", () => {
    renderRecent();
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Add to playlist" }),
    );
    const input = screen.getByRole("textbox", { name: "Search…" });
    input.focus();

    fireEvent.keyDown(input, { key: "ArrowDown" });

    expect(document.activeElement).toBe(input);
  });
});

describe("MoreMenu close-path focus return + resize + Esc submenu (P2-08b)", () => {
  function renderRecent(): void {
    render(
      <MoreMenu
        variant="recent"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
      />,
    );
  }

  function menuItems(): HTMLElement[] {
    return within(menuEl()).getAllByRole("menuitem");
  }

  function toggleItem(): HTMLElement {
    return within(menuEl()).getByRole("menuitem", { name: "Add to playlist" });
  }

  function menuClosed(): boolean {
    return document.body.querySelector('[role="menu"]') === null;
  }

  it("returns focus to the trigger when Escape closes the menu (item handler)", () => {
    renderRecent();
    openTrigger();
    expect(document.activeElement).toBe(menuItems()[0]);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(triggerEl());
  });

  it("returns focus to the trigger when Escape is dispatched on document", () => {
    renderRecent();
    openTrigger();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(triggerEl());
  });

  it("returns focus to the trigger on an outside mousedown while focus sits in the dropdown", () => {
    renderRecent();
    openTrigger();
    expect(document.activeElement).toBe(menuItems()[0]);

    fireEvent.mouseDown(document.body);

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(triggerEl());
  });

  it("does not steal focus on an outside mousedown when another control owns it", () => {
    renderRecent();
    openTrigger();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();

    fireEvent.mouseDown(outside);

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("closes the menu on window resize (stale-rect policy)", () => {
    renderRecent();
    openTrigger();
    expect(menuClosed()).toBe(false);

    fireEvent(window, new Event("resize"));

    expect(menuClosed()).toBe(true);
  });

  it("Escape closes the playlists submenu first and returns focus to its toggle, then closes the menu", () => {
    renderRecent();
    openTrigger();
    const toggle = toggleItem();
    fireEvent.click(toggle);
    const input = screen.getByRole("textbox", { name: "Search…" });
    input.focus();

    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByText("Playlists")).toBeNull();
    expect(menuClosed()).toBe(false);
    expect(document.activeElement).toBe(toggle);

    fireEvent.keyDown(toggle, { key: "Escape" });

    expect(menuClosed()).toBe(true);
    expect(document.activeElement).toBe(triggerEl());
  });

  it("does not return focus when the menu was opened as an anchor context menu", () => {
    const onClose = vi.fn();
    function AnchorHarness() {
      const [open, setOpen] = useState(true);
      return (
        <MoreMenu
          variant="recent"
          track={makeTrack()}
          driveItem={makeDriveItem()}
          token="tok"
          forceOpen={open}
          anchorPoint={{ x: 40, y: 40 }}
          onClose={() => {
            setOpen(false);
            onClose();
          }}
        />
      );
    }
    render(<AnchorHarness />);
    const first = menuItems()[0];
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first as HTMLElement, { key: "Escape" });

    expect(menuClosed()).toBe(true);
    expect(onClose).toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });

  it("marks the Add to playlist toggle as a menuitem exposing haspopup + expanded", () => {
    renderRecent();
    openTrigger();
    const toggle = toggleItem();
    expect(toggle.getAttribute("aria-haspopup")).toBe("menu");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("MoreMenu debug download toast trigger", () => {
  afterEach(() => {
    cleanup();
  });

  function dispatchDownloadToast(message: string) {
    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.DOWNLOAD_TOAST, { detail: { message } }),
      );
    });
  }

  it("DOWNLOAD_TOAST dispatch renders the DownloadToast with the message", () => {
    render(<MoreMenu track={makeTrack()} token="tok" />);

    dispatchDownloadToast("Downloaded: debug-test.mp3");

    expect(screen.getByText("Downloaded: debug-test.mp3")).not.toBeNull();
  });

  it("a second DOWNLOAD_TOAST replaces the message (latest wins)", () => {
    render(<MoreMenu track={makeTrack()} token="tok" />);
    dispatchDownloadToast("Downloaded: first.mp3");
    expect(screen.getByText("Downloaded: first.mp3")).not.toBeNull();

    dispatchDownloadToast("Downloaded: second.mp3");

    expect(screen.getByText("Downloaded: second.mp3")).not.toBeNull();
    expect(screen.queryByText("Downloaded: first.mp3")).toBeNull();
  });

  it("announces the toast through a polite live region (role=status)", () => {
    render(<MoreMenu track={makeTrack()} token="tok" />);

    dispatchDownloadToast("Downloaded: live-region.mp3");

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Downloaded: live-region.mp3");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("aria-atomic")).toBe("true");
  });

  it("unmount -> dispatching DOWNLOAD_TOAST is a no-op (listener cleaned up)", () => {
    const { unmount } = render(<MoreMenu track={makeTrack()} token="tok" />);
    unmount();

    expect(() => {
      dispatchDownloadToast("Downloaded: debug-test.mp3");
    }).not.toThrow();
  });
});

describe("MoreMenu single-row move enables 3-mode Move search", () => {
  it("passes searchModesEnabled=true to the FolderSelectionScreen opened from Move to…", () => {
    render(
      <MoreMenu
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
        currentFolderId="parent-1"
        currentFolderName="Parent"
        folderHistory={[{ id: "root", name: "My Drive" }]}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Move to…" }),
    );

    const picker = screen.getByTestId("move-picker-stub");
    expect(picker.getAttribute("data-search-modes-enabled")).toBe("true");
  });

  it("same-parent destination remains a no-op (no Drive move)", async () => {
    const setIsOpen = vi.fn();
    const onClose = vi.fn();
    const { result } = renderHook(() =>
      useMenuMove({
        driveItem: makeDriveItem(),
        token: "tok",
        currentFolderId: "parent-1",
        setIsOpen,
        onClose,
      }),
    );
    act(() => {
      result.current.setShowMoveScreen(true);
    });

    await act(async () => {
      await result.current.handleMove("parent-1");
    });

    expect(mocks.driveApi.moveFile).not.toHaveBeenCalled();
    expect(result.current.showMoveScreen).toBe(false);
    expect(setIsOpen).toHaveBeenCalledWith(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("useMenuMove error-path split (P2-09b-9) + missing-context guard (P2-09b-10)", () => {
  function renderMoveHook(
    over: Partial<Parameters<typeof useMenuMove>[0]> = {},
  ) {
    return renderHook(() =>
      useMenuMove({
        driveItem: makeDriveItem(),
        token: "tok",
        currentFolderId: "parent-1",
        setIsOpen: vi.fn(),
        ...over,
      }),
    );
  }

  it("still removes the row and skips the move_error toast when only the Dexie mirror fails", async () => {
    mocks.driveApi.moveFile.mockResolvedValue(undefined);
    mocks.db.files.update.mockRejectedValue(new Error("dexie closed"));
    const onRemoveItem = vi.fn();
    const onRefresh = vi.fn();
    const { result } = renderMoveHook({ onRemoveItem, onRefresh });

    await act(async () => {
      await result.current.handleMove("folder-9");
    });

    expect(mocks.driveApi.moveFile).toHaveBeenCalledWith(
      "tok",
      "track-1",
      "parent-1",
      "folder-9",
    );
    expect(onRemoveItem).toHaveBeenCalledWith("track-1");
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining(
          "local-mirror-move-failed",
        ) as unknown as string,
      }),
    );
  });

  it("reports move_error + refreshes and skips the row removal when the Drive move fails", async () => {
    mocks.driveApi.moveFile.mockRejectedValue(new Error("drive 500"));
    const onRemoveItem = vi.fn();
    const onRefresh = vi.fn();
    const { result } = renderMoveHook({ onRemoveItem, onRefresh });

    await act(async () => {
      await result.current.handleMove("folder-9");
    });

    expect(mocks.showErrorToast).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onRemoveItem).not.toHaveBeenCalled();
    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining("move-failed") as unknown as string,
      }),
    );
  });

  it("logs a warn and closes the picker instead of returning silently when context is missing", async () => {
    const { result } = renderMoveHook({ currentFolderId: undefined });
    act(() => {
      result.current.setShowMoveScreen(true);
    });

    await act(async () => {
      await result.current.handleMove("folder-9");
    });

    expect(mocks.driveApi.moveFile).not.toHaveBeenCalled();
    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("move-skipped") as unknown as string,
      }),
    );
    expect(result.current.showMoveScreen).toBe(false);
  });
});

describe("MoreMenu popup positioning clamps to viewport (P1)", () => {
  const originalVw = window.innerWidth;
  const originalVh = window.innerHeight;

  // jsdom exposes innerWidth/innerHeight as configurable own properties, so
  // defineProperty is the reliable way to stub them per-case.
  function setViewport(vw: number, vh: number): void {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: vw,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: vh,
    });
  }

  // Only right/top/bottom are read by getContextMenuStyle; the rest completes
  // the DOMRect shape (structurally assignable, no cast needed).
  function makeRect(top: number, bottom: number, right: number): DOMRect {
    return {
      top,
      right,
      bottom,
      left: right - 40,
      x: right - 40,
      y: top,
      width: 40,
      height: bottom - top,
      toJSON: () => {},
    };
  }

  afterEach(() => {
    setViewport(originalVw, originalVh);
  });

  interface Case {
    name: string;
    vw: number;
    vh: number;
    anchorPoint?: { x: number; y: number } | null;
    buttonRect?: DOMRect | null;
    openUpwards?: boolean;
    expected: Record<string, number>;
  }

  const W = 240; // w-60 on the dropdown portal
  const H = 250; // MENU_ESTIMATED_HEIGHT_PX
  const GAP = 8;

  it.each<Case>([
    {
      name: "identity: long-press point fits left+down → values unchanged",
      vw: 1280,
      vh: 800,
      anchorPoint: { x: 100, y: 100 },
      buttonRect: null,
      openUpwards: false,
      expected: { left: 100, top: 100 },
    },
    {
      name: "identity: trigger rect fits right+down (open downwards) → values unchanged",
      vw: 1280,
      vh: 800,
      buttonRect: makeRect(100, 140, 400),
      openUpwards: false,
      expected: { right: 1280 - 400, top: 148 },
    },
    {
      name: "identity: trigger rect fits right+up (open upwards) → values unchanged",
      vw: 1280,
      vh: 800,
      buttonRect: makeRect(700, 740, 400),
      openUpwards: true,
      expected: { right: 880, bottom: 800 - 700 + GAP },
    },
    {
      name: "long-press near right edge of a narrow screen → menu shifted flush right",
      vw: 360,
      vh: 640,
      anchorPoint: { x: 150, y: 100 },
      buttonRect: null,
      openUpwards: false,
      expected: { left: 360 - W, top: 100 },
    },
    {
      name: "long-press right-half but too close to left edge → menu pinned flush left",
      vw: 360,
      vh: 640,
      anchorPoint: { x: 200, y: 600 },
      buttonRect: null,
      openUpwards: false,
      expected: { right: 360 - W, bottom: 40 },
    },
    {
      name: "long-press in upper half too low for the menu height → top clamped",
      vw: 800,
      vh: 400,
      anchorPoint: { x: 100, y: 180 },
      buttonRect: null,
      openUpwards: false,
      expected: { left: 100, top: 400 - H },
    },
    {
      name: "long-press in lower half too high for the menu height → bottom clamped",
      vw: 800,
      vh: 400,
      anchorPoint: { x: 700, y: 220 },
      buttonRect: null,
      openUpwards: false,
      expected: { right: 100, bottom: 400 - H },
    },
    {
      name: "trigger near left edge on a narrow screen → menu pinned flush left",
      vw: 360,
      vh: 640,
      buttonRect: makeRect(300, 340, 100),
      openUpwards: true,
      expected: { right: 360 - W, bottom: 640 - 300 + GAP },
    },
    {
      name: "trigger opens upwards but not enough room above → bottom clamped",
      vw: 800,
      vh: 400,
      buttonRect: makeRect(50, 90, 500),
      openUpwards: true,
      expected: { right: 800 - 500, bottom: 400 - H },
    },
    {
      name: "trigger opens downwards but not enough room below → top clamped",
      vw: 800,
      vh: 400,
      buttonRect: makeRect(160, 200, 500),
      openUpwards: false,
      expected: { right: 800 - 500, top: 400 - H },
    },
    {
      name: "window smaller than the menu on both axes → pinned to top-left, no negative offsets",
      vw: 200,
      vh: 300,
      anchorPoint: { x: 100, y: 150 },
      buttonRect: null,
      openUpwards: false,
      expected: { left: 0, top: Math.max(300 - H, 0) },
    },
  ])("$name", (c) => {
    setViewport(c.vw, c.vh);
    expect(
      getContextMenuStyle({
        anchorPoint: c.anchorPoint,
        buttonRect: c.buttonRect ?? null,
        openUpwards: c.openUpwards ?? false,
      }),
    ).toEqual(c.expected);
  });

  it("renders the long-press menu inside a narrow viewport through the real component", () => {
    setViewport(360, 640);
    render(
      <MoreMenu
        track={makeTrack()}
        anchorPoint={{ x: 150, y: 100 }}
        forceOpen
      />,
    );

    const menu = menuEl();
    expect(menu.style.left).toBe(String(360 - W) + "px");
    expect(menu.style.top).toBe("100px");
  });
});

describe("MoreMenu shared-context capability gating", () => {
  it("hides Move to, Delete and Download in shared context when item capabilities are missing", () => {
    render(
      <MoreMenu
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="tok"
        sharedContext
      />,
    );
    openTrigger();
    expect(menuItemNames().sort()).toEqual([
      "Add to playlist",
      "Add to queue",
      "Copy link",
      "Pin to top",
      "Select multiple items",
      "Skip segments…",
    ]);
  });

  it("shows only the actions whose item capability is explicitly true in shared context", () => {
    render(
      <MoreMenu
        track={makeTrack()}
        driveItem={makeDriveItem({
          capabilities: { canEdit: true, canDelete: false, canDownload: false },
        })}
        token="tok"
        sharedContext
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Move to…" }),
    ).not.toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Delete" }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Download file" }),
    ).toBeNull();
    cleanup();

    render(
      <MoreMenu
        track={makeTrack()}
        driveItem={makeDriveItem({
          capabilities: { canEdit: false, canDelete: true, canDownload: true },
        })}
        token="tok"
        sharedContext
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Move to…" }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Delete" }),
    ).not.toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Download file" }),
    ).not.toBeNull();
  });

  it("keeps all default actions outside shared context even when item capabilities are false", () => {
    render(
      <MoreMenu
        track={makeTrack()}
        driveItem={makeDriveItem({
          capabilities: {
            canEdit: false,
            canDelete: false,
            canDownload: false,
          },
        })}
        token="tok"
      />,
    );
    openTrigger();
    const names = menuItemNames();
    expect(names).toContain("Move to…");
    expect(names).toContain("Delete");
    expect(names).toContain("Download file");
  });
});

describe("MoreMenu Telegram parity actions", () => {
  const tgTrack = () =>
    makeTrack({
      id: "-1001:7",
      title: "TG Song",
      source: "telegram",
      streamUrl: "",
      originalName: "tg.flac",
      durationSecs: 180,
    });
  const tgDriveItem = () =>
    makeDriveItem({
      id: "-1001:7",
      title: "TG Song",
      sourceKind: "telegram",
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
      trackInfo: tgTrack(),
    });

  it("default Telegram row menu offers local parity actions and hides move/delete without a Google token", () => {
    render(
      <MoreMenu
        variant="default"
        track={tgTrack()}
        driveItem={tgDriveItem()}
        token={null}
        onSelectMultiple={vi.fn()}
      />,
    );
    openTrigger();

    expect(menuItemNames().sort()).toEqual(
      [
        "Add to playlist",
        "Add to queue",
        "Download file",
        "Pin to top",
        "Select multiple items",
        "Skip segments\u2026",
      ].sort(),
    );
    for (const absent of [
      "Move to\u2026",
      "Delete",
      "Copy link",
      "Copy to\u2026",
    ]) {
      expect(
        within(menuEl()).queryByRole("menuitem", { name: absent }),
      ).toBeNull();
    }
  });

  it("track-only default Telegram menu offers queue/download/skip/pin/playlist without a token", () => {
    render(<MoreMenu variant="default" track={tgTrack()} token={null} />);
    openTrigger();
    expect(menuItemNames().sort()).toEqual(
      [
        "Add to playlist",
        "Add to queue",
        "Download file",
        "Pin to top",
        "Skip segments\u2026",
      ].sort(),
    );
  });

  it("Add to queue works for a Telegram row with no Google token", () => {
    render(
      <MoreMenu
        variant="default"
        track={tgTrack()}
        driveItem={tgDriveItem()}
        token={null}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: "Add to queue" }),
    );
    expect(mocks.showSuccessToast).toHaveBeenCalled();
  });

  it("queue variant shows Telegram locate/skip/pin parity and keeps Download/remove/Add to playlist", () => {
    render(
      <MoreMenu
        variant="queue"
        track={tgTrack()}
        onRemoveFromQueue={vi.fn()}
      />,
    );
    openTrigger();

    expect(menuItemNames().sort()).toEqual(
      [
        "Add to playlist",
        "Download file",
        "Pin to top",
        "Remove from Queue",
        "Show file location",
        "Skip segments\u2026",
      ].sort(),
    );
  });

  it("playerbar variant shows Telegram locate/skip/pin parity", () => {
    render(
      <MoreMenu
        variant="playerbar"
        track={tgTrack()}
        onToggleQueue={vi.fn()}
        isQueueOpen={false}
      />,
    );
    openTrigger();

    expect(menuItemNames().sort()).toEqual(
      [
        "Add to playlist",
        "Download file",
        "Pin to top",
        "Show file location",
        "Skip segments\u2026",
      ].sort(),
    );
    expect(
      within(menuEl()).getByRole("menuitemcheckbox", { name: "Play Queue" }),
    ).toBeTruthy();
  });

  it("playlist variant shows Telegram Download/Remove/Select plus locate/skip/pin", () => {
    render(
      <MoreMenu
        variant="playlist"
        track={tgTrack()}
        onSelectMultiple={vi.fn()}
        onRemoveFromPlaylist={vi.fn()}
      />,
    );
    openTrigger();

    expect(menuItemNames().sort()).toEqual(
      [
        "Download file",
        "Pin to top",
        "Remove from playlist",
        "Select multiple items",
        "Show file location",
        "Skip segments\u2026",
      ].sort(),
    );
  });

  it("recent variant shows Telegram Download/Add to playlist plus locate/skip/pin and no delete", () => {
    render(
      <MoreMenu
        variant="recent"
        track={tgTrack()}
        driveItem={tgDriveItem()}
        token="tok"
      />,
    );
    openTrigger();

    expect(menuItemNames().sort()).toEqual(
      [
        "Add to playlist",
        "Download file",
        "Pin to top",
        "Show file location",
        "Skip segments\u2026",
      ].sort(),
    );
    expect(
      within(menuEl()).queryByRole("menuitem", { name: "Delete" }),
    ).toBeNull();
  });
});
