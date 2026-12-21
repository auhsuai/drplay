import { act, fireEvent, within } from "@testing-library/react";
import type { DriveItem, Track } from "../../../types";
import { useAuthStore } from "../../../store/authStore";
import en from "../../../locales/en/translation.json";

export function makeTrack(over: Partial<Track> = {}): Track {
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

export function makeDriveItem(over: Partial<DriveItem> = {}): DriveItem {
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

export function openTrigger(): void {
  const trigger = document.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="menu"]',
  );
  if (!trigger) throw new Error("expected menu trigger");
  fireEvent.click(trigger);
}

export function menuEl(): HTMLElement {
  const menu = document.body.querySelector('[role="menu"]');
  if (!menu) throw new Error("expected open menu");
  return menu as HTMLElement;
}

export function menuItemNames(): string[] {
  return within(menuEl())
    .getAllByRole("menuitem")
    .map((b) => b.textContent?.trim() ?? "");
}

export function setGoogleConnected(connected: boolean): void {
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
export const TG_MENU_ITEM_NAMES = {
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
