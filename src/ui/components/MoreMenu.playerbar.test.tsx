// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  within,
  act,
} from "@testing-library/react";
import { MoreMenu } from "./MoreMenu";
import en from "../../locales/en/translation.json";
import { DEBUG_EVENTS } from "../debug/debugEvents";
import { makeTrack, makeDriveItem, menuEl, openTrigger, menuItemNames } from "./testUtils";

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
