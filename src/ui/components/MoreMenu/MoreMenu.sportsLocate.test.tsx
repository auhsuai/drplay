// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, within } from "@testing-library/react";
import { MoreMenu } from "../MoreMenu";
import en from "../../../locales/en/translation.json";
import { SPORTS_ROOT_ID, sportsMatchFolderId } from "../../../utils/sportsRoot";
import { makeTrack, makeDriveItem, openTrigger, menuEl } from "./testUtils";

const mocks = vi.hoisted(() => ({
  driveApi: { deleteFile: vi.fn(), moveFile: vi.fn() },
  db: { files: { delete: vi.fn(), update: vi.fn() } },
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
      t: (key: string, options?: Record<string, unknown> | string) => {
        const template = resolveKey(key);
        if (template === undefined) {
          return typeof options === "string" ? options : key;
        }
        return template;
      },
    }),
  };
});

vi.mock("../../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../../db/db", () => ({ db: mocks.db }));
vi.mock("../../../utils/errorLog", () => ({
  captureError: mocks.captureError,
}));
vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: mocks.showSuccessToast,
}));
vi.mock("../../../player/playerUiBus", () => ({
  emitPlayerUi: mocks.emitPlayerUi,
  onPlayerUi: () => () => undefined,
}));
vi.mock("../../../utils/playlists", () => ({
  getPlaylists: mocks.getPlaylists,
  addTrackToPlaylist: mocks.addTrackToPlaylist,
}));
vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set(mocks.pinnedIds),
}));
vi.mock("../../../utils/pins", () => ({
  pinItem: mocks.pinItem,
  unpinItem: mocks.unpinItem,
}));
vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => null,
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

const MATCH_ID = "abc123";
const SPORTS_TRACK_ID = sportsMatchFolderId(MATCH_ID);

function sportsTrack(over: Record<string, unknown> = {}) {
  return makeTrack({
    id: SPORTS_TRACK_ID,
    title: "Home vs Away",
    source: "sports",
    parentId: SPORTS_ROOT_ID,
    parentName: "Sports",
    ...over,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.pinnedIds.clear();
  mocks.getPlaylists.mockResolvedValue([]);
  mocks.pinItem.mockResolvedValue(true);
});

afterEach(() => {
  localStorage.clear();
  cleanup();
});

describe("MoreMenu — Sports has no Show file location item", () => {
  it.each(["queue", "playlist", "playerbar", "recent"] as const)(
    "%s variant hides the locate item for a Sports track",
    (variant) => {
      const track = sportsTrack();
      render(
        <MoreMenu
          variant={variant}
          track={track}
          driveItem={makeDriveItem({
            id: SPORTS_TRACK_ID,
            title: "Home vs Away",
            isFolder: false,
            sourceKind: "sports",
            parentId: SPORTS_ROOT_ID,
            trackInfo: track,
          })}
          token="google-tok"
        />,
      );
      openTrigger();

      expect(
        within(menuEl()).queryByRole("menuitem", { name: en.menu.navigate }),
      ).toBeNull();
    },
  );

  it("queue folder branch hides the locate item for a Sports folder id", () => {
    render(
      <MoreMenu
        variant="queue"
        queueFolder={{ id: SPORTS_TRACK_ID, name: "Home vs Away" }}
        token="google-tok"
      />,
    );
    openTrigger();

    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.menu.navigate }),
    ).toBeNull();
  });
});
