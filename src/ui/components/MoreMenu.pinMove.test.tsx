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
import { MoreMenu } from "./MoreMenu";
import { useMenuMove } from "./MoreMenu/useMenuMove";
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
