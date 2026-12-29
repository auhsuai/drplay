// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { MoreMenu } from "../MoreMenu";
import en from "../../../locales/en/translation.json";
import { HHPANDA_GATE_ENABLED_KEY } from "../../../utils/storageKeys";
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
      sources: [{ sv: 1, postId: "1", href: "https://example.invalid/1" }],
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

describe("MoreMenu — HHPanda Show file location", () => {
  it("episode row shows Show file location and dispatches locate-file with its synthetic identity", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    const onClose = vi.fn();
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
          onClose={onClose}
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
      expect(mocks.driveApi.deleteFile).not.toHaveBeenCalled();
      expect(mocks.driveApi.moveFile).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    } finally {
      window.removeEventListener("locate-file", spy);
    }
  });

  it("show folder row shows Show file location and dispatches locate-file with the folder id", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    try {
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
      expect((firstCall[0] as CustomEvent).detail).toEqual({
        fileId: SHOW_FOLDER_ID,
      });
      expect(mocks.driveApi.deleteFile).not.toHaveBeenCalled();
      expect(mocks.driveApi.moveFile).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("locate-file", spy);
    }
  });

  it("queue variant episode dispatches locate-file with the same episode identity", () => {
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
});
