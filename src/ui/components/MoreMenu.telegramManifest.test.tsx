// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { MoreMenu } from "./MoreMenu";
import en from "../../locales/en/translation.json";
import {
  makeTrack,
  makeDriveItem,
  openTrigger,
  menuEl,
  setGoogleConnected,
} from "./MoreMenu/testUtils";

const mocks = vi.hoisted(() => ({
  driveApi: { deleteFile: vi.fn(), moveFile: vi.fn() },
  db: {
    files: { delete: vi.fn(), update: vi.fn() },
    telegramManifests: { get: vi.fn(), put: vi.fn(), delete: vi.fn() },
    telegramTracks: { bulkDelete: vi.fn() },
  },
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  emitPlayerUi: vi.fn(),
  pinItem: vi.fn(),
  unpinItem: vi.fn(),
  enqueueTelegramCopyTracks: vi.fn(),
  copyToClipboard: vi.fn(),
  deleteTelegramManifest: vi.fn(),
  applyTelegramManifestDelete: vi.fn(),
  pickerProps: null as null | {
    onSelectFolder: (folderId: string) => void;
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
        if (typeof options !== "object") return template;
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
vi.mock("../../player/playerUiBus", () => ({
  emitPlayerUi: mocks.emitPlayerUi,
  onPlayerUi: () => () => undefined,
}));
vi.mock("../../utils/playlists", () => ({
  getPlaylists: mocks.getPlaylists,
  addTrackToPlaylist: mocks.addTrackToPlaylist,
  addTracksToPlaylist: vi.fn(),
}));
vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set<string>(),
}));
vi.mock("../../utils/pins", () => ({
  pinItem: mocks.pinItem,
  unpinItem: mocks.unpinItem,
}));
vi.mock("../../utils/telegramCopyEnqueue", () => ({
  enqueueTelegramCopyTracks: mocks.enqueueTelegramCopyTracks,
}));
vi.mock("../../utils/copyToClipboard", () => ({
  copyToClipboard: mocks.copyToClipboard,
}));
vi.mock("../../utils/telegramManifestOps", () => ({
  deleteTelegramManifest: mocks.deleteTelegramManifest,
  applyTelegramManifestDelete: mocks.applyTelegramManifestDelete,
}));
vi.mock("../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: (props: {
    onSelectFolder: (folderId: string) => void;
  }) => {
    mocks.pickerProps = props;
    return (
      <button
        type="button"
        data-testid="copy-picker-choose"
        onClick={() => {
          props.onSelectFolder("dest-google");
        }}
      />
    );
  },
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

function manifestTrack() {
  return makeTrack({
    id: "tgmanifest:-1001:77",
    source: "telegram",
    title: "movie.mkv",
    artist: "",
    originalName: "movie.mkv",
    size: 3000,
    telegramManifest: {
      peerId: "-1001",
      messageId: 77,
      status: "ok",
      partCount: 2,
      okCount: 2,
      missingCount: 0,
      corruptCount: 0,
      parts: [
        { messageId: 50, size: 1000 },
        { messageId: 51, size: 2000 },
      ],
    },
  });
}

function manifestRow() {
  return {
    accountId: "telegram:42",
    peerId: "-1001",
    messageId: 77,
    topicId: null,
    fileName: "movie.mkv.drplay-manifest.json",
    status: "ok",
    originalName: "movie.mkv",
    totalSize: 3000,
    parts: [],
    partMessageIds: [50, 51],
    indexedAt: 1,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pickerProps = null;
  mocks.getPlaylists.mockResolvedValue([]);
  mocks.pinItem.mockResolvedValue(true);
  mocks.copyToClipboard.mockResolvedValue(true);
  mocks.db.telegramManifests.get.mockResolvedValue(manifestRow());
  mocks.deleteTelegramManifest.mockResolvedValue({
    deletedMessageIds: [50, 51, 77],
    failed: [],
    deletedCount: 3,
    totalCount: 3,
    partial: false,
  });
  mocks.applyTelegramManifestDelete.mockResolvedValue({
    removed: true,
    deletedPartIds: [50, 51],
  });
  setGoogleConnected(true);
});

afterEach(() => {
  cleanup();
  setGoogleConnected(false);
});

describe("MoreMenu split-manifest actions", () => {
  it("opens the download dialog with the manifest original-name base", () => {
    const track = manifestTrack();
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({ id: track.id, title: track.title, trackInfo: track })}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.download }),
    );
    const input = document.querySelector<HTMLInputElement>(
      "#download-file-name",
    );
    expect(input).not.toBeNull();
    expect(input?.value).toBe("movie");
  });

  it("queues a manifest track for copy-to-Google as one manifest input", () => {
    const track = manifestTrack();
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({ id: track.id, title: track.title, trackInfo: track })}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.copy_to }),
    );
    const choose = document.querySelector<HTMLButtonElement>(
      '[data-testid="copy-picker-choose"]',
    );
    if (choose === null) throw new Error("expected copy picker");
    fireEvent.click(choose);
    expect(mocks.enqueueTelegramCopyTracks).toHaveBeenCalledWith(
      [
        {
          peerId: "-1001",
          messageId: 77,
          fileName: "movie.mkv",
          mimeType: "",
          totalSize: 3000,
          manifest: true,
        },
      ],
      "dest-google",
    );
  });

  it("confirms deleting N parts + manifest, invokes the backend, and applies the outcome", async () => {
    const track = manifestTrack();
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({ id: track.id, title: track.title, trackInfo: track })}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", {
        name: en.telegram.manifest.delete_action,
      }),
    );
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain(en.telegram.manifest.delete_title);
    expect(dialog?.textContent).toContain("2 part message(s)");
    expect(dialog?.textContent).toContain("3 messages total");

    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-testid="manifest-delete-confirm"]',
    );
    if (confirm === null) throw new Error("expected delete confirm button");
    fireEvent.click(confirm);

    await waitFor(() => {
      expect(mocks.deleteTelegramManifest).toHaveBeenCalledWith("-1001", 77);
    });
    await waitFor(() => {
      expect(mocks.applyTelegramManifestDelete).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ messageId: 77 }),
        expect.objectContaining({ deletedMessageIds: [50, 51, 77] }),
      );
    });
    await waitFor(() => {
      expect(mocks.showSuccessToast).toHaveBeenCalledWith(
        "Deleted 3 message(s) from Telegram.",
      );
    });
  });

  it("keeps the row and reports a partial delete through an error toast", async () => {
    mocks.deleteTelegramManifest.mockResolvedValue({
      deletedMessageIds: [50],
      failed: [
        { messageId: 51, code: "server_error" },
        { messageId: 77, code: "server_error" },
      ],
      deletedCount: 1,
      totalCount: 3,
      partial: true,
    });
    mocks.applyTelegramManifestDelete.mockResolvedValue({
      removed: false,
      deletedPartIds: [50],
    });
    const track = manifestTrack();
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({ id: track.id, title: track.title, trackInfo: track })}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", {
        name: en.telegram.manifest.delete_action,
      }),
    );
    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-testid="manifest-delete-confirm"]',
    );
    if (confirm === null) throw new Error("expected delete confirm button");
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(mocks.showErrorToast).toHaveBeenCalledWith(
        "Deleted 1 of 3 messages; 2 could not be deleted.",
      );
    });
    expect(mocks.showSuccessToast).not.toHaveBeenCalled();
  });

  it("maps manifest delete rejection codes to localized error text", async () => {
    mocks.deleteTelegramManifest.mockRejectedValue({
      code: "manifest_incomplete",
      message: "manifest_incomplete: missing part",
    });
    const track = manifestTrack();
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({ id: track.id, title: track.title, trackInfo: track })}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", {
        name: en.telegram.manifest.delete_action,
      }),
    );
    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-testid="manifest-delete-confirm"]',
    );
    if (confirm === null) throw new Error("expected delete confirm button");
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(mocks.showErrorToast).toHaveBeenCalledWith(
        "one or more manifest parts are missing or corrupted",
      );
    });
  });
});
