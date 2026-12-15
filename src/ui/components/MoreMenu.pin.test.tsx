// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
  within,
  act,
} from "@testing-library/react";
import { MoreMenu } from "./MoreMenu";
import { db } from "../../db/db";
import { useAuthStore } from "../../store/authStore";
import { USER_EMAIL_KEY } from "../../utils/storageKeys";
import type { Track, DriveItem } from "../../types";
import en from "../../locales/en/translation.json";

const mocks = vi.hoisted(() => ({
  driveApi: {
    deleteFile: vi.fn(),
    moveFile: vi.fn(),
  },
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  emitPlayerUi: vi.fn(),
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
      t: (key: string) => resolveKey(key) ?? key,
    }),
    initReactI18next: { type: "3rdParty", init: () => undefined },
  };
});

vi.mock("../../utils/driveApi", () => mocks.driveApi);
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
}));

const A_EMAIL = "a@example.com";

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

function menuClosed(): boolean {
  return document.body.querySelector('[role="menu"]') === null;
}

async function hasPinRow(email: string, id: string): Promise<boolean> {
  const row = await db.pins.get([email, id]);
  return row !== undefined && row.deleted !== true;
}

function setAccount(email: string): void {
  act(() => {
    useAuthStore.setState({
      userProfile: { name: email, email, picture: "" },
    });
  });
  localStorage.setItem(USER_EMAIL_KEY, email);
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.getPlaylists.mockResolvedValue([]);
  localStorage.clear();
  await db.pins.clear();
  setAccount(A_EMAIL);
});

afterEach(async () => {
  cleanup();
  await db.pins.clear();
  localStorage.clear();
  act(() => {
    useAuthStore.setState({ userProfile: null });
  });
});

describe("MoreMenu Pin to top (real pin table, current account)", () => {
  it("pins a Drive file into the current account's DB rows, then unpins it", async () => {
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
      await within(menuEl()).findByRole("menuitem", { name: "Pin to top" }),
    );

    await waitFor(async () => {
      expect(await hasPinRow(A_EMAIL, "track-1")).toBe(true);
    });
    const row = await db.pins.get([A_EMAIL, "track-1"]);
    expect(row?.userEmail).toBe(A_EMAIL);
    await waitFor(() => {
      expect(menuClosed()).toBe(true);
    });
    expect(onClose).toHaveBeenCalled();

    openTrigger();
    fireEvent.click(
      await within(menuEl()).findByRole("menuitem", {
        name: "Unpin from top",
      }),
    );

    await waitFor(async () => {
      expect(await db.pins.get([A_EMAIL, "track-1"])).toBeUndefined();
    });
    await waitFor(() => {
      expect(menuClosed()).toBe(true);
    });

    openTrigger();
    expect(
      await within(menuEl()).findByRole("menuitem", { name: "Pin to top" }),
    ).toBeTruthy();
  });

  it("pins/unpins a Drive folder that has no token and no trackInfo", async () => {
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
      await within(menuEl()).findByRole("menuitem", { name: "Pin to top" }),
    );
    await waitFor(async () => {
      expect(await hasPinRow(A_EMAIL, "folder-9")).toBe(true);
    });
    await waitFor(() => {
      expect(menuClosed()).toBe(true);
    });

    openTrigger();
    fireEvent.click(
      await within(menuEl()).findByRole("menuitem", {
        name: "Unpin from top",
      }),
    );
    await waitFor(async () => {
      expect(await hasPinRow(A_EMAIL, "folder-9")).toBe(false);
    });
  });

  it("shows and persists Pin/Unpin in the recent variant for a file", async () => {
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
      await within(menuEl()).findByRole("menuitem", { name: "Pin to top" }),
    );
    await waitFor(async () => {
      expect(await hasPinRow(A_EMAIL, "track-1")).toBe(true);
    });
    await waitFor(() => {
      expect(menuClosed()).toBe(true);
    });

    openTrigger();
    expect(
      await within(menuEl()).findByRole("menuitem", {
        name: "Unpin from top",
      }),
    ).toBeTruthy();
  });

  it("shows and persists Pin in the recent variant for a folder without track/token", async () => {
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
      await within(menuEl()).findByRole("menuitem", { name: "Pin to top" }),
    );
    await waitFor(async () => {
      expect(await hasPinRow(A_EMAIL, "folder-r")).toBe(true);
    });
    expect(screen.queryByText("Download file")).toBeNull();
  });
});
