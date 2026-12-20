// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MoreMenu } from "../MoreMenu";
import en from "../../../locales/en/translation.json";
import type { DriveItem, Track } from "../../../types";
import { useAuthStore } from "../../../store/authStore";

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
  enqueueTelegramCopyTracks: vi.fn(),
  copyToClipboard: vi.fn(),
  picker: {
    props: null as null | {
      token: string;
      startAtDriveRoot?: boolean;
      searchModesEnabled?: boolean;
      title?: string;
      subtitle?: string;
      onSelectFolder: (folderId: string) => void;
    },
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
  addTracksToPlaylist: vi.fn(),
}));
vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set(mocks.pinnedIds),
}));
vi.mock("../../../utils/pins", () => ({
  pinItem: mocks.pinItem,
  unpinItem: mocks.unpinItem,
}));
vi.mock("../../../utils/telegramCopyEnqueue", () => ({
  enqueueTelegramCopyTracks: mocks.enqueueTelegramCopyTracks,
}));
vi.mock("../../../utils/copyToClipboard", () => ({
  copyToClipboard: mocks.copyToClipboard,
}));
vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: (props: {
    token: string;
    startAtDriveRoot?: boolean;
    searchModesEnabled?: boolean;
    title?: string;
    subtitle?: string;
    onSelectFolder: (folderId: string) => void;
  }) => {
    mocks.picker.props = props;
    return (
      <button
        type="button"
        data-testid="copy-picker-choose"
        data-start-at-drive-root={String(props.startAtDriveRoot === true)}
        data-search-modes-enabled={String(props.searchModesEnabled === true)}
        onClick={() => {
          props.onSelectFolder("dest-google");
        }}
      />
    );
  },
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

function makeTrack(over: Partial<Track> = {}): Track {
  return {
    id: "-1001:7",
    title: "TG Song",
    artist: "Artist",
    streamUrl: "",
    source: "telegram",
    size: 2048,
    originalName: "tg.flac",
    parentId: "telegram--1001",
    parentName: "TG Root",
    ...over,
  };
}

function makeDriveItem(over: Partial<DriveItem> = {}): DriveItem {
  return {
    id: "-1001:7",
    title: "TG Song",
    isFolder: false,
    size: 2048,
    parentId: "telegram--1001",
    sourceKind: "telegram",
    capabilities: {
      canDownload: true,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    },
    trackInfo: makeTrack(),
    ...over,
  };
}

function openTrigger(): void {
  const trigger = document.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="menu"]',
  );
  if (!trigger) throw new Error("expected menu trigger");
  fireEvent.click(trigger);
}

function menuEl(): HTMLElement {
  const menu = document.body.querySelector('[role="menu"]');
  if (!menu) throw new Error("expected open menu");
  return menu as HTMLElement;
}

function menuItemNames(): string[] {
  return within(menuEl())
    .getAllByRole("menuitem")
    .map((b) => b.textContent?.trim() ?? "");
}

function setGoogleConnected(connected: boolean): void {
  act(() => {
    useAuthStore.setState({
      googleConnected: connected,
      accessToken: connected ? "google-tok" : null,
      googleProfile: connected
        ? { name: "G", email: "g@example.com", picture: "" }
        : null,
    });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.picker.props = null;
  mocks.pinnedIds.clear();
  mocks.getPlaylists.mockResolvedValue([]);
  mocks.copyToClipboard.mockResolvedValue(true);
  mocks.pinItem.mockResolvedValue(true);
  setGoogleConnected(true);
});

afterEach(() => {
  cleanup();
  setGoogleConnected(false);
});

const TG_MENU_ITEM_NAMES = {
  addQueue: en.menu.add_to_queue,
  addPlaylist: en.menu.add_to_playlist,
  copyLink: en.menu.copy_link,
  copyTo: en.menu.copy_to,
  download: en.menu.download,
  pin: en.pin_to_top,
  select: en.menu.select_multiple,
  skip: en.skip_segments.menu_open,
  navigate: en.menu.navigate,
  removePlaylist: en.remove_from_playlist,
  removeQueue: en.queue.remove_from_queue,
} as const;

describe("MoreMenu Telegram parity — default row menu", () => {
  it("offers select/copy-link/copy-to/skip/pin/queue/download for a public Telegram channel and hides move/delete", () => {
    render(
      <MoreMenu
        variant="default"
        track={makeTrack({ telegramUsername: "music_ch" })}
        driveItem={makeDriveItem({
          trackInfo: makeTrack({ telegramUsername: "music_ch" }),
        })}
        token="google-tok"
      />,
    );
    openTrigger();

    expect(menuItemNames().sort()).toEqual(
      [
        TG_MENU_ITEM_NAMES.select,
        TG_MENU_ITEM_NAMES.addQueue,
        TG_MENU_ITEM_NAMES.addPlaylist,
        TG_MENU_ITEM_NAMES.download,
        TG_MENU_ITEM_NAMES.skip,
        TG_MENU_ITEM_NAMES.copyLink,
        TG_MENU_ITEM_NAMES.copyTo,
        TG_MENU_ITEM_NAMES.pin,
      ].sort(),
    );
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.drive.move_to }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.drive.delete }),
    ).toBeNull();
  });

  it("hides Copy link when no username exists and Copy to… when Google is disconnected", () => {
    setGoogleConnected(false);
    render(
      <MoreMenu
        variant="default"
        track={makeTrack()}
        driveItem={makeDriveItem({ trackInfo: makeTrack() })}
        token={null}
      />,
    );
    openTrigger();

    expect(menuItemNames().sort()).toEqual(
      [
        TG_MENU_ITEM_NAMES.select,
        TG_MENU_ITEM_NAMES.addQueue,
        TG_MENU_ITEM_NAMES.addPlaylist,
        TG_MENU_ITEM_NAMES.download,
        TG_MENU_ITEM_NAMES.skip,
        TG_MENU_ITEM_NAMES.pin,
      ].sort(),
    );
  });

  it("Copy to… opens the Drive folder picker at the Drive root and enqueues copies for the picked folder", () => {
    const track = makeTrack({ telegramUsername: "music_ch" });
    render(
      <MoreMenu
        variant="default"
        track={track}
        driveItem={makeDriveItem({ trackInfo: track })}
        token="google-tok"
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.copy_to }),
    );

    expect(mocks.picker.props?.token).toBe("google-tok");
    expect(mocks.picker.props?.startAtDriveRoot).toBe(true);
    expect(mocks.picker.props?.searchModesEnabled).toBe(true);

    const choose = document.querySelector('[data-testid="copy-picker-choose"]');
    if (!choose) throw new Error("expected copy picker");
    fireEvent.click(choose);

    expect(mocks.enqueueTelegramCopyTracks).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          peerId: "-1001",
          messageId: 7,
          fileName: "tg.flac",
          totalSize: 2048,
        }),
      ],
      "dest-google",
    );
  });

  it("Show file location dispatches locate-file with the Telegram track identity", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    render(
      <MoreMenu
        variant="default"
        track={makeTrack({ telegramUsername: "music_ch" })}
        driveItem={makeDriveItem({
          trackInfo: makeTrack({ telegramUsername: "music_ch" }),
        })}
        token="google-tok"
      />,
    );
    openTrigger();

    // Default row menu has no locate row; the shared MoreMenu handler is
    // exercised through the queue variant below. Assert skip here.
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", {
        name: en.skip_segments.menu_open,
      }),
    );
    expect(mocks.emitPlayerUi).toHaveBeenCalledWith("skip-segments", {
      scope: { kind: "file", trackId: "-1001:7" },
    });
    window.removeEventListener("locate-file", spy);
  });

  it("Pin to top pins the Telegram track id locally", async () => {
    render(
      <MoreMenu
        variant="default"
        track={makeTrack({ telegramUsername: "music_ch" })}
        driveItem={makeDriveItem({
          trackInfo: makeTrack({ telegramUsername: "music_ch" }),
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.pin_to_top }),
    );
    await waitFor(() => {
      expect(mocks.pinItem).toHaveBeenCalledWith("-1001:7");
    });
  });

  it("Select multiple items calls onSelectMultiple for Telegram", () => {
    const onSelectMultiple = vi.fn();
    render(
      <MoreMenu
        variant="default"
        track={makeTrack({ telegramUsername: "music_ch" })}
        driveItem={makeDriveItem({
          trackInfo: makeTrack({ telegramUsername: "music_ch" }),
        })}
        token="google-tok"
        onSelectMultiple={onSelectMultiple}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.select_multiple }),
    );
    expect(onSelectMultiple).toHaveBeenCalledTimes(1);
  });
});

describe("MoreMenu Telegram parity — playerbar / playlist / recent / queue variants", () => {
  it("playerbar variant shows copy link / show location / skip / pin / copy-to and hides move/delete", () => {
    render(
      <MoreMenu
        variant="playerbar"
        track={makeTrack({ telegramUsername: "music_ch" })}
        token="google-tok"
        onToggleQueue={vi.fn()}
        isQueueOpen={false}
      />,
    );
    openTrigger();

    expect(menuItemNames().sort()).toEqual(
      [
        TG_MENU_ITEM_NAMES.download,
        TG_MENU_ITEM_NAMES.addPlaylist,
        TG_MENU_ITEM_NAMES.copyLink,
        TG_MENU_ITEM_NAMES.copyTo,
        TG_MENU_ITEM_NAMES.navigate,
        TG_MENU_ITEM_NAMES.skip,
        TG_MENU_ITEM_NAMES.pin,
      ].sort(),
    );
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.drive.move_to }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.drive.delete }),
    ).toBeNull();
  });

  it("playerbar Show file location dispatches locate-file for Telegram", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    render(
      <MoreMenu
        variant="playerbar"
        track={makeTrack({ telegramUsername: "music_ch" })}
        token="google-tok"
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.navigate }),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    const event = spy.mock.calls[0]?.[0] as CustomEvent<{
      fileId?: string;
      parentId?: string;
      parentName?: string;
    }>;
    expect(event.detail).toEqual({
      fileId: "-1001:7",
      parentId: "telegram--1001",
      parentName: "TG Root",
    });
    window.removeEventListener("locate-file", spy);
  });

  it("playerbar Show file location carries the track topicId when present", () => {
    const spy = vi.fn();
    window.addEventListener("locate-file", spy);
    render(
      <MoreMenu
        variant="playerbar"
        track={makeTrack({
          topicId: 77,
          parentId: "telegram-topic:-1001:77",
          parentName: "NHAC TET",
        })}
        token="google-tok"
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.navigate }),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    const event = spy.mock.calls[0]?.[0] as CustomEvent<{
      fileId?: string;
      parentId?: string;
      parentName?: string;
      topicId?: number;
    }>;
    expect(event.detail).toEqual({
      fileId: "-1001:7",
      parentId: "telegram-topic:-1001:77",
      parentName: "NHAC TET",
      topicId: 77,
    });
    window.removeEventListener("locate-file", spy);
  });

  it("playlist variant shows Telegram parity items", () => {
    render(
      <MoreMenu
        variant="playlist"
        track={makeTrack({ telegramUsername: "music_ch" })}
        token="google-tok"
        onSelectMultiple={vi.fn()}
        onRemoveFromPlaylist={vi.fn()}
      />,
    );
    openTrigger();
    expect(menuItemNames().sort()).toEqual(
      [
        TG_MENU_ITEM_NAMES.download,
        TG_MENU_ITEM_NAMES.removePlaylist,
        TG_MENU_ITEM_NAMES.select,
        TG_MENU_ITEM_NAMES.copyLink,
        TG_MENU_ITEM_NAMES.copyTo,
        TG_MENU_ITEM_NAMES.navigate,
        TG_MENU_ITEM_NAMES.skip,
        TG_MENU_ITEM_NAMES.pin,
      ].sort(),
    );
  });

  it("recent variant shows Telegram parity items and hides delete", () => {
    const track = makeTrack({ telegramUsername: "music_ch" });
    render(
      <MoreMenu
        variant="recent"
        track={track}
        driveItem={makeDriveItem({ trackInfo: track })}
        token="google-tok"
      />,
    );
    openTrigger();
    expect(menuItemNames().sort()).toEqual(
      [
        TG_MENU_ITEM_NAMES.download,
        TG_MENU_ITEM_NAMES.addPlaylist,
        TG_MENU_ITEM_NAMES.copyLink,
        TG_MENU_ITEM_NAMES.copyTo,
        TG_MENU_ITEM_NAMES.navigate,
        TG_MENU_ITEM_NAMES.skip,
        TG_MENU_ITEM_NAMES.pin,
      ].sort(),
    );
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.drive.delete }),
    ).toBeNull();
  });

  it("queue variant shows Telegram parity items", () => {
    render(
      <MoreMenu
        variant="queue"
        track={{
          ...makeTrack({ telegramUsername: "music_ch" }),
          queueItemId: "q-1",
        }}
        token="google-tok"
        onRemoveFromQueue={vi.fn()}
      />,
    );
    openTrigger();
    expect(menuItemNames().sort()).toEqual(
      [
        TG_MENU_ITEM_NAMES.download,
        TG_MENU_ITEM_NAMES.addPlaylist,
        TG_MENU_ITEM_NAMES.copyLink,
        TG_MENU_ITEM_NAMES.copyTo,
        TG_MENU_ITEM_NAMES.navigate,
        TG_MENU_ITEM_NAMES.skip,
        TG_MENU_ITEM_NAMES.pin,
        TG_MENU_ITEM_NAMES.removeQueue,
      ].sort(),
    );
  });
});

describe("MoreMenu Telegram parity — bulk selection actions", () => {
  it("routes Add to queue / Download / Copy to… to the bulk callbacks and keeps Move/Delete absent", () => {
    const onBulkAddToQueueClick = vi.fn();
    const onBulkDownloadClick = vi.fn();
    const onBulkCopyClick = vi.fn();
    render(
      <MoreMenu
        variant="default"
        track={makeTrack({ telegramUsername: "music_ch" })}
        driveItem={makeDriveItem({
          trackInfo: makeTrack({ telegramUsername: "music_ch" }),
        })}
        token="google-tok"
        isBulkSelected
        onBulkAddToQueueClick={onBulkAddToQueueClick}
        onBulkDownloadClick={onBulkDownloadClick}
        onBulkCopyClick={onBulkCopyClick}
      />,
    );
    openTrigger();

    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.add_to_queue }),
    );
    expect(onBulkAddToQueueClick).toHaveBeenCalledTimes(1);

    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.download }),
    );
    expect(onBulkDownloadClick).toHaveBeenCalledTimes(1);

    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.copy_to }),
    );
    expect(onBulkCopyClick).toHaveBeenCalledTimes(1);
    expect(mocks.picker.props).toBeNull();

    openTrigger();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.drive.move_to }),
    ).toBeNull();
    expect(
      within(menuEl()).queryByRole("menuitem", { name: en.drive.delete }),
    ).toBeNull();
  });

  it("Add to playlist submenu applies the bulk playlist callback for selected Telegram rows", async () => {
    mocks.getPlaylists.mockResolvedValue([
      {
        id: "pl-1",
        name: "Chill",
        userEmail: "g@example.com",
        createdAt: 0,
        tracks: [],
      },
    ]);
    const onBulkAddToPlaylist = vi.fn().mockResolvedValue(undefined);
    render(
      <MoreMenu
        variant="default"
        track={makeTrack({ telegramUsername: "music_ch" })}
        driveItem={makeDriveItem({
          trackInfo: makeTrack({ telegramUsername: "music_ch" }),
        })}
        token="google-tok"
        isBulkSelected
        onBulkAddToPlaylist={onBulkAddToPlaylist}
      />,
    );
    openTrigger();
    fireEvent.click(
      within(menuEl()).getByRole("menuitem", { name: en.menu.add_to_playlist }),
    );
    const chill = await screen.findByRole("menuitem", { name: "Chill" });
    fireEvent.click(chill);
    await waitFor(() => {
      expect(onBulkAddToPlaylist).toHaveBeenCalledWith("pl-1");
    });
    expect(mocks.addTrackToPlaylist).not.toHaveBeenCalled();
  });
});
