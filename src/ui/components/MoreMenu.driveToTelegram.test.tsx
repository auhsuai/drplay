// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";

import en from "../../locales/en/translation.json";
import { MoreMenu } from "./MoreMenu";
import {
  makeDriveItem,
  makeTrack,
  menuEl,
  openTrigger,
  setGoogleConnected,
} from "./MoreMenu/testUtils";

const mocks = vi.hoisted(() => ({
  enqueueDriveToTelegramCopies: vi.fn(),
  requestUploadPanel: vi.fn(),
  copyDriveToTelegramFolder: vi.fn(),
  showFolderSummary: vi.fn(),
  showErrorToast: vi.fn(),
  dialogProps: null as null | {
    onSelect: (target: {
      peerId: string;
      topicId?: number;
      targetName: string;
    }) => void;
    onCancel: () => void;
  },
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

vi.mock("../../utils/driveApi", () => ({
  deleteFile: vi.fn(),
  moveFile: vi.fn(),
}));
vi.mock("../../db/db", () => ({
  db: { files: { delete: vi.fn(), update: vi.fn() } },
}));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));
vi.mock("../../utils/driveToTelegramFolder", () => ({
  copyDriveToTelegramFolder: mocks.copyDriveToTelegramFolder,
}));
vi.mock("../../utils/driveToTelegramFolderFeedback", () => ({
  showDriveToTelegramFolderCopySummary: mocks.showFolderSummary,
}));
vi.mock("../../player/playerUiBus", () => ({
  emitPlayerUi: vi.fn(),
  onPlayerUi: () => () => undefined,
}));
vi.mock("../../utils/playlists", () => ({
  getPlaylists: vi.fn().mockResolvedValue([]),
  addTrackToPlaylist: vi.fn(),
  addTracksToPlaylist: vi.fn(),
}));
vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set<string>(),
}));
vi.mock("../../utils/pins", () => ({
  pinItem: vi.fn(),
  unpinItem: vi.fn(),
}));
vi.mock("../../utils/telegramCopyEnqueue", () => ({
  enqueueTelegramCopyTracks: vi.fn(),
}));
vi.mock("../../utils/copyToClipboard", () => ({
  copyToClipboard: vi.fn(),
}));
vi.mock("../../utils/uploadPanelRequest", () => ({
  requestUploadPanel: mocks.requestUploadPanel,
}));
vi.mock("../../utils/uploadQueue", () => ({
  enqueueDriveToTelegramCopies: mocks.enqueueDriveToTelegramCopies,
}));
vi.mock("../../ui/components/DriveToTelegramDialog", () => ({
  DriveToTelegramDialog: (props: {
    onSelect: (target: {
      peerId: string;
      topicId?: number;
      targetName: string;
    }) => void;
    onCancel: () => void;
  }) => {
    mocks.dialogProps = props;
    return (
      <button
        type="button"
        data-testid="drive-telegram-dialog-choose"
        onClick={() => {
          props.onSelect({
            peerId: "-1001",
            topicId: 77,
            targetName: "Music · Chill",
          });
        }}
      />
    );
  },
}));

function driveTrack() {
  return makeTrack({
    id: "drive-1",
    title: "song",
    originalName: "song.flac",
    source: "google",
    size: 2048,
    parentId: "folder-1",
    resourceKey: "rk-1",
    telegramUsername: undefined,
    topicId: undefined,
  });
}

function driveItem() {
  return makeDriveItem({
    id: "drive-1",
    title: "song",
    size: 2048,
    parentId: "folder-1",
    sourceKind: "google",
    resourceKey: "rk-1",
    trackInfo: driveTrack(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dialogProps = null;
  setGoogleConnected(true);
});

afterEach(() => {
  cleanup();
  setGoogleConnected(false);
});

describe("MoreMenu Drive -> Telegram copy action", () => {
  it("shows Copy to Telegram for a Drive media file and enqueues the picked target", () => {
    render(
      <MoreMenu
        variant="default"
        track={driveTrack()}
        driveItem={driveItem()}
        token="google-tok"
      />,
    );
    openTrigger();

    fireEvent.click(
      within(menuEl()).getByRole("menuitem", {
        name: en.menu.copy_to_telegram,
      }),
    );
    expect(mocks.dialogProps).not.toBeNull();
    const choose = document.querySelector<HTMLButtonElement>(
      '[data-testid="drive-telegram-dialog-choose"]',
    );
    if (choose === null) throw new Error("expected target dialog");
    fireEvent.click(choose);

    expect(mocks.enqueueDriveToTelegramCopies).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          driveFileId: "drive-1",
          resourceKey: "rk-1",
          fileName: "song.flac",
          mimeType: "audio/flac",
          totalSize: 2048,
          parentId: "folder-1",
          target: {
            peerId: "-1001",
            topicId: 77,
            targetName: "Music · Chill",
          },
        }),
      ],
      "folder-1",
    );
    expect(mocks.requestUploadPanel).toHaveBeenCalledTimes(1);
  });

  it("routes bulk-selected rows to the bulk callback instead of opening the dialog", () => {
    const onBulkCopyToTelegramClick = vi.fn();
    render(
      <MoreMenu
        variant="default"
        track={driveTrack()}
        driveItem={driveItem()}
        token="google-tok"
        isBulkSelected
        onBulkCopyToTelegramClick={onBulkCopyToTelegramClick}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", {
        name: en.menu.copy_to_telegram,
      }),
    );
    expect(onBulkCopyToTelegramClick).toHaveBeenCalledTimes(1);
    expect(mocks.dialogProps).toBeNull();
  });

  it("copies a Drive folder by scanning it after the target is chosen", async () => {
    const folder = makeDriveItem({
      id: "folder-9",
      title: "Albums",
      isFolder: true,
      parentId: "root-1",
      sourceKind: "shared",
      trackInfo: undefined,
    });
    mocks.copyDriveToTelegramFolder.mockResolvedValue({
      total: 2,
      queued: 2,
      skipped: 0,
      failed: 0,
      truncated: false,
      empty: false,
    });
    render(
      <MoreMenu variant="default" driveItem={folder} token="google-tok" />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", {
        name: en.menu.copy_to_telegram,
      }),
    );
    expect(mocks.dialogProps).not.toBeNull();
    const choose = document.querySelector<HTMLButtonElement>(
      '[data-testid="drive-telegram-dialog-choose"]',
    );
    if (choose === null) throw new Error("expected target dialog");
    fireEvent.click(choose);

    expect(mocks.copyDriveToTelegramFolder).toHaveBeenCalledWith(
      "google-tok",
      expect.objectContaining({
        id: "folder-9",
        title: "Albums",
        isFolder: true,
      }),
      { peerId: "-1001", topicId: 77, targetName: "Music · Chill" },
      "root-1",
    );
    await waitFor(() => {
      expect(mocks.showFolderSummary).toHaveBeenCalledWith(expect.any(Function), {
        total: 2,
        queued: 2,
        skipped: 0,
        failed: 0,
        truncated: false,
        empty: false,
      });
    });
    expect(mocks.requestUploadPanel).toHaveBeenCalledTimes(1);
  });

  it("hides the action for Telegram tracks and Telegram pseudo-folders", () => {
    const tgTrack = makeTrack({ telegramUsername: "music_ch" });
    render(
      <MoreMenu
        variant="default"
        track={tgTrack}
        driveItem={makeDriveItem({ trackInfo: tgTrack })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", {
        name: en.menu.copy_to_telegram,
      }),
    ).toBeNull();
    cleanup();

    render(
      <MoreMenu
        variant="default"
        driveItem={makeDriveItem({
          id: "-1001",
          title: "TG Forum",
          isFolder: true,
          sourceKind: "telegram",
          trackInfo: undefined,
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", {
        name: en.menu.copy_to_telegram,
      }),
    ).toBeNull();
  });
});
