import { describe, expect, it } from "vitest";
import { buildAvailableFilterValues } from "./filterValueAggregation";
import type { DriveFile, TelegramTrackRow } from "../db/db";

function file(
  id: string,
  name: string,
  overrides: Partial<DriveFile> = {},
): DriveFile {
  return {
    id,
    name,
    mimeType: "audio/mpeg",
    parentId: "root-a",
    trashed: false,
    isFolder: false,
    userEmail: "account-a",
    ...overrides,
  };
}

describe("buildAvailableFilterValues", () => {
  it("counts account/root-scoped library values from Drive + Telegram + metadata", () => {
    const files = [
      file("f1", "One.mp3"),
      file("f2", "Two.mp3"),
      file("f3", "Three.flac"),
      file("f4", "Other account.mp3", { userEmail: "account-b" }),
      file("f5", "Outside root.mp3", { parentId: "other-root" }),
      file("f6", "Trash.mp3", { trashed: true }),
    ];
    const metadata = new Map([
      [
        "f1",
        {
          title: "One",
          artist: "Artist A",
          album: "Album A",
          genre: "Pop",
          duration: 120,
          durationEstimated: false,
          pictureData: new Uint8Array([1]),
          pictureDataFull: null,
          v: 5,
        },
      ],
      [
        "f3",
        {
          title: "Three",
          artist: "Artist B",
          album: "Album B",
          genre: "Rock",
          duration: 240,
          durationEstimated: false,
          pictureData: null,
          pictureDataFull: null,
          v: 5,
        },
      ],
    ]);
    const telegramTracks: TelegramTrackRow[] = [
      {
        accountId: "account-a",
        peerId: "-100",
        messageId: 1,
        title: "TG",
        performer: "TG Artist",
        durationSecs: 30,
        fileName: "tg.ogg",
        fileSize: 100,
        indexedAt: 1,
      },
      {
        accountId: "account-b",
        peerId: "-200",
        messageId: 2,
        title: "Other",
        performer: "Other",
        durationSecs: 30,
        fileName: "other.mp3",
        fileSize: 100,
        indexedAt: 1,
      },
    ];
    const values = buildAvailableFilterValues({
      accountId: "account-a",
      files,
      metadata,
      telegramTracks,
      playCounts: [
        { id: "f1", count: 3, userEmail: "account-a" },
        { id: "telegram:-100:1", count: 1, userEmail: "account-a" },
      ],
      rootFolders: [
        { id: "root-a", name: "Music" },
        { id: "telegram--100", name: "TG Root", source: "telegram" },
      ],
    });

    expect(values.type).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "mp3", count: 2 }),
        expect.objectContaining({ value: "flac", count: 1 }),
        expect.objectContaining({ value: "ogg", count: 1 }),
      ]),
    );
    expect(values.type).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "flac", count: 2 }),
      ]),
    );
    expect(values.source).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "drive", count: 3 }),
        expect.objectContaining({ value: "telegram", count: 1 }),
      ]),
    );
    expect(values.root).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Music", count: 3 }),
        expect.objectContaining({ value: "TG Root", count: 1 }),
      ]),
    );
    expect(values.artist).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Artist A", count: 1 }),
        expect.objectContaining({ value: "Artist B", count: 1 }),
        expect.objectContaining({ value: "TG Artist", count: 1 }),
      ]),
    );
    expect(values.artist).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "Other" })]),
    );
    expect(values.watched).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "true", count: 2 }),
        expect.objectContaining({ value: "false", count: 2 }),
      ]),
    );
    expect(values.watched).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "unknown" })]),
    );
    expect(values.plays).toBeUndefined();
    expect(values.year).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "unknown", count: 4 }),
      ]),
    );
    expect(values.artist).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "unknown", count: 1 }),
      ]),
    );
  });

  it("aggregates enriched codec/subtitle values from Drive and cached Telegram metadata", () => {
    const files = [
      file("f1", "Clip.mkv", { mimeType: "video/x-matroska" }),
      file("f2", "Song.mp3"),
    ];
    const metadata = new Map([
      [
        "f1",
        {
          title: "Clip",
          artist: "A",
          duration: 120,
          durationEstimated: false,
          codec: "hevc",
          videoWidth: 1920,
          videoHeight: 1080,
          hasSubtitle: true,
          pictureData: null,
          pictureDataFull: null,
          v: 8,
        },
      ],
      [
        "-100:1",
        {
          title: "TG",
          artist: "TG Artist",
          duration: 30,
          durationEstimated: false,
          codec: "flac",
          pictureData: null,
          pictureDataFull: null,
          v: 8,
        },
      ],
    ]);
    const telegramTracks: TelegramTrackRow[] = [
      {
        accountId: "account-a",
        peerId: "-100",
        messageId: 1,
        title: "TG",
        performer: "TG Artist",
        durationSecs: 30,
        fileName: "tg.flac",
        fileSize: 100,
        indexedAt: 1,
      },
    ];
    const values = buildAvailableFilterValues({
      accountId: "account-a",
      files,
      metadata,
      telegramTracks,
      playCounts: [],
      rootFolders: [
        { id: "root-a", name: "Music" },
        { id: "telegram--100", name: "TG Root", source: "telegram" },
      ],
    });
    expect(values.codec).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "hevc", count: 1 }),
        expect.objectContaining({ value: "flac", count: 1 }),
        expect.objectContaining({ value: "unknown", count: 1 }),
      ]),
    );
    expect(values.subtitle).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "true", count: 1 }),
        expect.objectContaining({ value: "unknown", count: 2 }),
      ]),
    );
  });

  it("uses recent history for recent/unknown counts and leaves folders unknown for history", () => {
    const values = buildAvailableFilterValues({
      accountId: "account-a",
      files: [
        file("f1", "One.mp3"),
        file("folder", "Folder", { isFolder: true }),
      ],
      metadata: new Map(),
      telegramTracks: [],
      playCounts: [],
      recentTracks: [
        {
          id: "f1",
          userEmail: "account-a",
          createdAt: 1_700_000_000_000,
        },
      ],
      rootFolders: [{ id: "root-a", name: "Music" }],
    });
    // The played file is known for recent; the folder has no history field.
    expect(values.recent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "unknown", count: 1 }),
      ]),
    );
    expect(values.watched).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "true", count: 1 }),
        expect.objectContaining({ value: "unknown", count: 1 }),
      ]),
    );
    expect(values.plays).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "unknown", count: 1 }),
      ]),
    );
  });
});
