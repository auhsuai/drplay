import { act, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { useVirtualizer } from "@tanstack/react-virtual";
import { createElement } from "react";
import { PlaylistView } from "./PlaylistView";
import { DEBUG_EVENTS } from "../debug/debugEvents";
import type { Playlist } from "../../utils/playlists";

export const TRACK = {
  id: "t1",
  title: "Track 1",
  artist: "Artist 1",
  streamUrl: "https://example.com/t1.mp3",
  parentId: "parent-1",
  parentName: "Folder One",
};

export const TRACK_2 = {
  id: "t2",
  title: "Track 2",
  artist: "Artist 2",
  streamUrl: "https://example.com/t2.mp3",
  parentId: "parent-2",
  parentName: "Folder Two",
};

export const TRACK_3 = {
  id: "t3",
  title: "Track 3",
  artist: "Artist 3",
  streamUrl: "https://example.com/t3.mp3",
  parentId: "parent-3",
  parentName: "Folder Three",
};

export const TRACK_4 = {
  id: "t4",
  title: "Track 4",
  artist: "Artist 4",
  streamUrl: "https://example.com/t4.mp3",
  parentId: "parent-4",
  parentName: "Folder Four",
};

export const TRACK_5 = {
  id: "t5",
  title: "Track 5",
  artist: "Artist 5",
  streamUrl: "https://example.com/t5.mp3",
  parentId: "parent-5",
  parentName: "Folder Five",
};

export const FULL_PLAYLIST: Playlist = {
  id: "pl-1",
  userEmail: "u@example.com",
  name: "My Mix",
  createdAt: 1000,
  tracks: [TRACK],
};

export const TWO_TRACK_PLAYLIST: Playlist = {
  ...FULL_PLAYLIST,
  tracks: [TRACK, TRACK_2],
};

export const THREE_TRACK_PLAYLIST: Playlist = {
  ...FULL_PLAYLIST,
  tracks: [TRACK, TRACK_2, TRACK_3],
};

export const FIVE_TRACK_PLAYLIST: Playlist = {
  ...FULL_PLAYLIST,
  tracks: [TRACK, TRACK_2, TRACK_3, TRACK_4, TRACK_5],
};

export function dispatchPlaylistEmpty() {
  act(() => {
    window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.PLAYLIST_EMPTY));
  });
}

export function renderView(
  playlistId = "pl-1",
  onPlay: (
    track: import("../../types").Track,
    contextQueue?: import("../../types").Track[],
  ) => void = vi.fn(),
) {
  return render(createElement(PlaylistView, { playlistId, onPlay }));
}

/** The row's own element (role="button" wrapper around the title). */
export function rowEl(title: string): HTMLElement {
  const row = screen.getByText(title).closest("div[role='button']");
  if (row === null) throw new Error(`expected row button for ${title}`);
  return row as HTMLElement;
}

/** estimateSize of the options the component last handed to useVirtualizer. */
export function lastEstimateSize(): number | undefined {
  const calls = vi.mocked(useVirtualizer).mock.calls;
  const last = calls[calls.length - 1];
  return last?.[0].estimateSize(0);
}
