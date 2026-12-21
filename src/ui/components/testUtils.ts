import { fireEvent, within } from "@testing-library/react";
import { expect } from "vitest";
import type { Track, DriveItem } from "../../types";
import type { Playlist } from "../../utils/playlists";

export function makeTrack(over: Partial<Track> = {}): Track {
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

export function makeDriveItem(over: Partial<DriveItem> = {}): DriveItem {
  return {
    id: "track-1",
    title: "My Song",
    isFolder: false,
    size: 1000,
    trackInfo: makeTrack(),
    ...over,
  };
}

export function makePlaylist(over: Partial<Playlist> = {}): Playlist {
  return {
    id: "pl-1",
    userEmail: "u@example.com",
    name: "Chill",
    createdAt: 0,
    tracks: [],
    ...over,
  };
}

export function menuEl(): HTMLElement {
  const menu = document.body.querySelector('[role="menu"]');
  expect(menu).not.toBeNull();
  return menu as HTMLElement;
}

export function triggerEl(): HTMLButtonElement {
  const trigger = document.querySelector<HTMLButtonElement>(
    '[aria-haspopup="menu"]',
  );
  expect(trigger).not.toBeNull();
  return trigger as HTMLButtonElement;
}

export function openTrigger(): void {
  fireEvent.click(triggerEl());
}

export function menuItemNames(): string[] {
  return within(menuEl())
    .getAllByRole("menuitem")
    .map((b) => b.textContent?.trim() ?? "");
}
