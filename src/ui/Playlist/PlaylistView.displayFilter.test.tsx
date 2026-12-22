// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaylistView } from "./PlaylistView";
import en from "../../locales/en/translation.json";
import { writeDisplayFilterQuery } from "../../utils/displayFilter";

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
  const t = (key: string, options?: Record<string, unknown> | string) => {
    const count = typeof options === "object" ? options.count : undefined;
    const pluralKey =
      typeof count === "number"
        ? `${key}_${count === 1 ? "one" : "other"}`
        : key;
    const value = resolveKey(pluralKey) ?? resolveKey(key) ?? key;
    if (typeof options === "object") {
      return value.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
        const replacement = options[name];
        return typeof replacement === "string" ||
          typeof replacement === "number"
          ? String(replacement)
          : "";
      });
    }
    return value;
  };
  return {
    initReactI18next: { type: "3rdParty", init: () => undefined },
    useTranslation: () => ({ t, i18n: { language: "en" } }),
  };
});

vi.mock("lucide-react", () => {
  const Stub = () => null;
  return Object.fromEntries(
    [
      "Music",
      "Play",
      "X",
      "Trash2",
      "Camera",
      "Ellipsis",
      "LoaderCircle",
      "SquareCheckBig",
      "MapPin",
      "ListX",
      "Link",
      "Check",
      "Square",
      "CircleAlert",
      "Info",
      "GripVertical",
      "Download",
      "Copy",
      "SkipForward",
      "Pin",
      "PinOff",
    ].map((name) => [name, Stub]),
  );
});

const mocks = vi.hoisted(() => ({
  getPlaylistById: vi.fn(),
  updatePlaylist: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
}));
vi.mock("../../utils/playlists", () => ({
  getPlaylistById: mocks.getPlaylistById,
  removeTrackFromPlaylist: vi.fn(),
  removeTracksFromPlaylist: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  deletePlaylist: vi.fn(),
  updatePlaylist: mocks.updatePlaylist,
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
vi.mock("../components/ImageCropperModal", () => ({
  ImageCropperModal: () => null,
}));
vi.mock("../components/MoreMenu", () => ({ MoreMenu: () => null }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        size: 60,
        start: i * 60,
      })),
    getTotalSize: () => count * 60,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
  })),
}));

const PLAYLIST = {
  id: "pl-1",
  userEmail: "default",
  name: "My Mix",
  createdAt: 1000,
  tracks: [
    {
      id: "good.flac",
      title: "Good Playlist",
      artist: "Artist",
      streamUrl: "",
      originalName: "good.flac",
    },
    {
      id: "bad.mp3",
      title: "Bad Playlist",
      artist: "Artist",
      streamUrl: "",
      originalName: "bad.mp3",
    },
  ],
};

describe("PlaylistView display filter", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.getPlaylistById.mockResolvedValue(PLAYLIST);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("filters playlist rows live and shows the visible count only", async () => {
    render(<PlaylistView playlistId="pl-1" onPlay={vi.fn()} />);
    expect(await screen.findByText("Good Playlist")).not.toBeNull();
    expect(screen.getByText("Bad Playlist")).not.toBeNull();
    expect(screen.getAllByText("2 items").length).toBeGreaterThanOrEqual(1);

    act(() => {
      writeDisplayFilterQuery("type:flac");
    });

    await waitFor(() => {
      expect(screen.getByText("Good Playlist")).not.toBeNull();
      expect(screen.queryByText("Bad Playlist")).toBeNull();
      expect(screen.getAllByText("1 item").length).toBeGreaterThanOrEqual(1);
    });
    expect(document.body.textContent ?? "").not.toContain("Bad Playlist");
    expect(document.body.textContent ?? "").not.toContain("2 items");

    act(() => {
      writeDisplayFilterQuery("");
    });
    await waitFor(() => {
      expect(screen.getByText("Bad Playlist")).not.toBeNull();
    });
  });
});
