// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { MoreMenu } from "../MoreMenu";
import en from "../../../locales/en/translation.json";
import { HHPANDA_GATE_ENABLED_KEY } from "../../../utils/storageKeys";
import {
  makeTrack,
  makeDriveItem,
  openTrigger,
  menuEl,
  menuItemNames,
} from "./testUtils";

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

const SHOW_FOLDER_ID = "hhpanda-show:tien-nghich";
const EPISODE_ID = "hhpanda:tien-nghich:tap-1";

function hhpandaEpisodeTrack(over: Record<string, unknown> = {}) {
  return makeTrack({
    id: EPISODE_ID,
    title: "Tập 1",
    source: "hhpanda",
    parentId: SHOW_FOLDER_ID,
    parentName: "Tiên Nghịch",
    hhpanda: {
      slug: "tien-nghich",
      ep: "tap-1",
      sources: [{ sv: 1, id: "1" }],
    },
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

describe("MoreMenu — HHPanda Show file location removed from default menu", () => {
  it("episode row in the default explorer menu does not show Show file location", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    const track = hhpandaEpisodeTrack();
    try {
      render(
        <MoreMenu
          variant="default"
          track={track}
          driveItem={makeDriveItem({
            id: EPISODE_ID,
            title: "Tập 1",
            isFolder: false,
            sourceKind: "hhpanda",
            parentId: SHOW_FOLDER_ID,
            trackInfo: track,
          })}
          token="google-tok"
        />,
      );
      openTrigger();

      expect(
        within(menuEl()).queryByRole("menuitem", { name: en.menu.navigate }),
      ).toBeNull();
      expect(spy).not.toHaveBeenCalled();
      expect(mocks.driveApi.deleteFile).not.toHaveBeenCalled();
      expect(mocks.driveApi.moveFile).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("locate-file", spy);
    }
  });

  it("show folder row in the default explorer menu has no Show file location or Select multiple", () => {
    render(
      <MoreMenu
        variant="default"
        driveItem={makeDriveItem({
          id: SHOW_FOLDER_ID,
          title: "Tiên Nghịch",
          isFolder: true,
          sourceKind: "hhpanda",
          parentId: "hhpanda",
          trackInfo: undefined,
        })}
        token="google-tok"
        onSelectMultiple={vi.fn()}
      />,
    );
    openTrigger();

    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.menu.navigate }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", {
        name: en.menu.select_multiple,
      }),
    ).toBeNull();
    expect(menuItemNames().sort()).toEqual(
      [en.skip_segments.menu_open, en.pin_to_top].sort(),
    );
  });

  it("the HHPanda root row does not offer Show file location", () => {
    render(
      <MoreMenu
        variant="default"
        driveItem={makeDriveItem({
          id: "hhpanda",
          title: "HHPanda",
          isFolder: true,
          sourceKind: "hhpanda",
          parentId: "virtual-root",
          trackInfo: undefined,
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.menu.navigate }),
    ).toBeNull();
  });

  it("queue variant episode still dispatches locate-file with the same episode identity", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    try {
      render(
        <MoreMenu
          variant="queue"
          track={hhpandaEpisodeTrack()}
          token="google-tok"
        />,
      );
      openTrigger();
      fireEvent.click(
        within(menuEl()).getByRole("menuitem", { name: en.menu.navigate }),
      );
      expect(spy).toHaveBeenCalledTimes(1);
      const firstCall = spy.mock.calls[0];
      if (firstCall === undefined)
        throw new Error("expected locate-file event");
      expect((firstCall[0] as CustomEvent).detail).toMatchObject({
        fileId: EPISODE_ID,
        parentId: SHOW_FOLDER_ID,
        parentName: "Tiên Nghịch",
      });
    } finally {
      window.removeEventListener("locate-file", spy);
    }
  });
});

describe("MoreMenu — Download visibility for HHPanda / SieuTamPhim", () => {
  it("episode row offers Download while the gate is on", () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    const track = hhpandaEpisodeTrack();
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({
          id: EPISODE_ID,
          title: "Tập 1",
          isFolder: false,
          sourceKind: "hhpanda",
          parentId: SHOW_FOLDER_ID,
          trackInfo: track,
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).getByRole("menuitem", { name: en.menu.download }),
    ).toBeInTheDocument();
  });

  it("episode row hides Download while the gate is off", () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "false");
    const track = hhpandaEpisodeTrack();
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({
          id: EPISODE_ID,
          title: "Tập 1",
          isFolder: false,
          sourceKind: "hhpanda",
          parentId: SHOW_FOLDER_ID,
          trackInfo: track,
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.menu.download }),
    ).toBeNull();
  });

  it("show folder rows never offer Download (whole-show download is not supported)", () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    const { unmount } = render(
      <MoreMenu
        variant="default"
        driveItem={makeDriveItem({
          id: SHOW_FOLDER_ID,
          title: "Tiên Nghịch",
          isFolder: true,
          sourceKind: "hhpanda",
          parentId: "hhpanda",
          trackInfo: undefined,
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.menu.download }),
    ).toBeNull();
    unmount();

    const STP_SHOW_ID = "stp-show:conan";
    render(
      <MoreMenu
        variant="default"
        driveItem={makeDriveItem({
          id: STP_SHOW_ID,
          title: "Conan",
          isFolder: true,
          sourceKind: "sieutamphim",
          parentId: "sieutamphim",
          trackInfo: undefined,
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.menu.download }),
    ).toBeNull();
  });

  it("SieuTamPhim episode row offers Download while the gate is on", () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    const track = makeTrack({
      id: "stp:conan:tap-5",
      title: "Tập 5",
      source: "sieutamphim",
      parentId: "stp-show:conan",
      parentName: "Conan",
      stp: {
        slug: "conan",
        ep: "tap-5",
        servers: ["hx", "kp"],
        hasHx: true,
        hasKp: true,
      },
    });
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({
          id: "stp:conan:tap-5",
          title: "Tập 5",
          isFolder: false,
          sourceKind: "sieutamphim",
          parentId: "stp-show:conan",
          trackInfo: track,
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).getByRole("menuitem", { name: en.menu.download }),
    ).toBeInTheDocument();
  });

  it("Rophim (source3) episode row offers Download while the gate is on and hides it when off", () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    const showId = "vs3_1234567890abcdef12345678";
    const episodeId = "ve3_abcdef1234567890abcdef12";
    const track = makeTrack({
      id: `source3:${showId}:${episodeId}`,
      title: "Tập 11",
      source: "source3",
      parentId: `source3-server:${showId}:kk:vietsub`,
      parentName: "KK - Vietsub (12 tập)",
      showTitle: "Đấu La Đại Lục",
      source3: {
        showId,
        episodeId,
        epKey: "11",
        serverKey: "kk:vietsub",
        serverLabel: "KK - Vietsub",
      },
    });
    const renderMenu = () =>
      render(
        <MoreMenu
          variant="default"
          track={track}
          driveItem={makeDriveItem({
            id: `source3:${showId}:${episodeId}`,
            title: "Tập 11",
            isFolder: false,
            sourceKind: "source3",
            parentId: `source3-server:${showId}:kk:vietsub`,
            trackInfo: track,
          })}
          token="google-tok"
        />,
      );

    const first = renderMenu();
    openTrigger();
    expect(
      within(menuEl()).getByRole("menuitem", { name: en.menu.download }),
    ).toBeInTheDocument();
    first.unmount();

    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "false");
    renderMenu();
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.menu.download }),
    ).toBeNull();
  });
});

const SOURCE3_SHOW_ID = "vs3_1234567890abcdef12345678";
const WEB_SHOW_FOLDERS: ReadonlyArray<{
  label: string;
  id: string;
  sourceKind: "hhpanda" | "sieutamphim" | "source3";
  parentId: string;
}> = [
  {
    label: "hhpanda show folder",
    id: SHOW_FOLDER_ID,
    sourceKind: "hhpanda",
    parentId: "hhpanda",
  },
  {
    label: "stp show folder",
    id: "stp-show:conan",
    sourceKind: "sieutamphim",
    parentId: "sieutamphim",
  },
  {
    label: "source3 show folder",
    id: `source3-show:${SOURCE3_SHOW_ID}`,
    sourceKind: "source3",
    parentId: "source3",
  },
  {
    label: "source3 server folder",
    id: `source3-server:${SOURCE3_SHOW_ID}:kk:long-tieng`,
    sourceKind: "source3",
    parentId: "source3",
  },
];

describe("MoreMenu — web show folder menu (Skip segments + Pin only)", () => {
  for (const folder of WEB_SHOW_FOLDERS) {
    it(`${folder.label} renders only Skip segments and Pin, without token`, () => {
      render(
        <MoreMenu
          variant="default"
          driveItem={makeDriveItem({
            id: folder.id,
            title: "Show",
            isFolder: true,
            sourceKind: folder.sourceKind,
            parentId: folder.parentId,
            trackInfo: undefined,
          })}
          token={null}
          onSelectMultiple={vi.fn()}
        />,
      );
      openTrigger();

      expect(menuItemNames().sort()).toEqual(
        [en.skip_segments.menu_open, en.pin_to_top].sort(),
      );
      expect(
        within(menuEl()).queryByRole("menuitem", {
          name: en.menu.select_multiple,
        }),
      ).toBeNull();
      expect(
        within(menuEl()).queryByRole("menuitem", { name: en.menu.navigate }),
      ).toBeNull();
    });
  }

  it("shows Unpin from top for an already-pinned web show folder", () => {
    for (const folder of WEB_SHOW_FOLDERS) {
      mocks.pinnedIds.clear();
      mocks.pinnedIds.add(folder.id);
      const { unmount } = render(
        <MoreMenu
          variant="default"
          driveItem={makeDriveItem({
            id: folder.id,
            title: "Show",
            isFolder: true,
            sourceKind: folder.sourceKind,
            parentId: folder.parentId,
            trackInfo: undefined,
          })}
          token={null}
        />,
      );
      openTrigger();
      expect(menuItemNames().sort()).toEqual(
        [en.skip_segments.menu_open, en.unpin_from_top].sort(),
      );
      unmount();
    }
  });

  it("Skip segments on a web show folder emits the local folder scope without a token", () => {
    render(
      <MoreMenu
        variant="default"
        driveItem={makeDriveItem({
          id: SHOW_FOLDER_ID,
          title: "Tiên Nghịch",
          isFolder: true,
          sourceKind: "hhpanda",
          parentId: "hhpanda",
          trackInfo: undefined,
        })}
        token={null}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", {
        name: en.skip_segments.menu_open,
      }),
    );
    expect(mocks.emitPlayerUi).toHaveBeenCalledWith("skip-segments", {
      scope: { kind: "folder", folderId: SHOW_FOLDER_ID },
    });
  });
});

describe("MoreMenu — Drive and Telegram rows keep Select multiple", () => {
  it("Drive folder row still offers Select multiple", () => {
    render(
      <MoreMenu
        variant="default"
        driveItem={makeDriveItem({
          id: "drive-folder-1",
          title: "Drive Folder",
          isFolder: true,
          sourceKind: undefined,
          parentId: "root",
          trackInfo: undefined,
          capabilities: {
            canDownload: true,
            canEdit: true,
            canAddChildren: true,
            canDelete: true,
          },
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).getByRole("menuitem", {
        name: en.menu.select_multiple,
      }),
    ).toBeInTheDocument();
  });

  it("Drive file row still offers Select multiple", () => {
    const track = makeTrack({
      id: "drive-file-1",
      title: "Drive Song",
      source: "google",
    });
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({
          id: "drive-file-1",
          title: "Drive Song",
          isFolder: false,
          sourceKind: undefined,
          parentId: "root",
          trackInfo: track,
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).getByRole("menuitem", {
        name: en.menu.select_multiple,
      }),
    ).toBeInTheDocument();
  });

  it("Telegram row still offers Select multiple", () => {
    render(
      <MoreMenu
        variant="default"
        track={makeTrack()}
        driveItem={makeDriveItem()}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).getByRole("menuitem", {
        name: en.menu.select_multiple,
      }),
    ).toBeInTheDocument();
  });
});
