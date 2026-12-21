// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  fireEvent,
  within,
  cleanup,
} from "@testing-library/react";
import { MoreMenu } from "./MoreMenu";
import en from "../../locales/en/translation.json";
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
