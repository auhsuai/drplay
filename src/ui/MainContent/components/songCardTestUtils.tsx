// @vitest-environment jsdom
import { vi } from "vitest";
import { getTrackMetadata } from "../../../utils/metadata";
import type { DriveItem } from "../../../types";

vi.mock("../../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
}));

// react-i18next has no initialized instance in the node test env (i18n.ts
// touches localStorage at import time), so stub useTranslation to return the
// fallback passed to t(), matching every other component test in the repo.
// initReactI18next is stubbed too: the real src/i18n module (pulled in
// transitively via MoreMenu → playlists) calls i18n.use(initReactI18next),
// which i18next would reject with "passing an undefined module" otherwise.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    // A string second arg is a fallback; an object is interpolation
    // options (incl. `count`, which picks the _one/_other plural form).
    // Returning the options object for a plural key would make React
    // try to render it — return the key instead, as before.
    t: (key: string, options?: Record<string, unknown> | string) =>
      typeof options === "string" ? options : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

export const mockedFetch = vi.mocked(getTrackMetadata);

export function makeItem(over: Partial<DriveItem> = {}): DriveItem {
  return {
    id: "track-1",
    title: "My Song",
    isFolder: false,
    trackInfo: {
      id: "track-1",
      title: "My Song",
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: "my song.mp3",
    },
    ...over,
  };
}

export const baseProps = {
  onPlay: () => {},
  onOpenFolder: () => {},
  token: "tok",
  currentFolderId: "root",
  currentFolderName: "Root",
  folderHistory: [],
  onRefresh: () => {},
};
