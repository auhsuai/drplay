import { describe, expect, it } from "vitest";
import {
  collectAvailableFilterValues,
  fileExtension,
  filterableItemFromDriveFile,
  filterableItemFromSearchDoc,
  filterableItemFromSearchHit,
  filterableItemFromStoredFields,
  filterableItemFromTelegramRow,
} from "./filterAdapter";
import type { SearchDoc, SearchHit } from "./searchEngine";
import type { DriveFile, TelegramTrackRow } from "../db/db";

const file: DriveFile = {
  id: "f1",
  name: "Track.FLAC",
  mimeType: "audio/flac",
  parentId: "root",
  size: 1234,
  modifiedTime: "2024-05-01T00:00:00.000Z",
  trashed: false,
  isFolder: false,
  userEmail: "default",
};

const telegram: TelegramTrackRow = {
  accountId: "default",
  peerId: "-1001",
  messageId: 7,
  title: "TG Title",
  performer: "TG Artist",
  durationSecs: 180,
  fileName: "tg.mp3",
  fileSize: 2048,
  indexedAt: 1,
};

describe("filterAdapter", () => {
  it("extracts extensions and maps Drive files with unknown fields left undefined", () => {
    expect(fileExtension("Track.FLAC")).toBe("flac");
    expect(fileExtension("noext")).toBeUndefined();
    expect(fileExtension(".hidden")).toBeUndefined();
    const item = filterableItemFromDriveFile(file, {
      rootId: "root",
      rootName: "Library",
      inLibrary: true,
      source: "google",
    });
    expect(item).toMatchObject({
      id: "f1",
      name: "Track.FLAC",
      extension: "flac",
      mediaKind: "audio",
      isFolder: false,
      source: "google",
      rootId: "root",
      rootName: "Library",
      inLibrary: true,
      size: 1234,
      modifiedTime: "2024-05-01T00:00:00.000Z",
    });
    expect(item.addedAt).toBeUndefined();
    expect(item.playCount).toBeUndefined();
    expect(item.hasCover).toBeUndefined();
    expect(item.hasLyrics).toBeUndefined();
    expect(item.path).toBeUndefined();
    const dated = filterableItemFromDriveFile(
      {
        ...file,
        createdTime: "2023-02-03T00:00:00.000Z",
        md5Checksum: "abc",
      },
      { source: "google" },
    );
    expect(dated.addedAt).toBe("2023-02-03T00:00:00.000Z");
  });

  it("maps Telegram rows with telegram source and public id", () => {
    const item = filterableItemFromTelegramRow(telegram, { inLibrary: true });
    expect(item).toMatchObject({
      id: "-1001:7",
      name: "tg.mp3",
      title: "TG Title",
      artist: "TG Artist",
      extension: "mp3",
      source: "telegram",
      rootId: "telegram--1001",
      durationSecs: 180,
      size: 2048,
      isFolder: false,
      inLibrary: true,
    });
  });

  it("maps SearchDoc and SearchHit basic fields", () => {
    const doc: SearchDoc = {
      id: "f1",
      name: "Track.flac",
      isFolder: false,
      parentId: "root",
      mimeType: "audio/flac",
      title: "Title",
      artist: "Artist",
      album: "Album",
      genre: "Rock",
      year: 2020,
      bitrate: 900,
      bitDepth: 24,
      sampleRate: 96000,
      codec: "flac",
      videoWidth: 1920,
      videoHeight: 1080,
      hasSubtitle: true,
      durationSecs: 200,
      hasCover: true,
      playCount: 2,
      lastPlayedAt: 1000,
      watched: true,
      source: "google",
      size: 10,
      createdTime: "2024-02-02T00:00:00.000Z",
      modifiedTime: "2024-01-01T00:00:00.000Z",
    };
    const item = filterableItemFromSearchDoc(doc, { inLibrary: true });
    expect(item).toMatchObject({
      id: "f1",
      title: "Title",
      artist: "Artist",
      album: "Album",
      genre: "Rock",
      year: 2020,
      bitrate: 900,
      bitDepth: 24,
      sampleRate: 96000,
      codec: "flac",
      videoWidth: 1920,
      videoHeight: 1080,
      hasSubtitle: true,
      addedAt: "2024-02-02T00:00:00.000Z",
      durationSecs: 200,
      hasCover: true,
      playCount: 2,
      lastPlayedAt: 1000,
      watched: true,
      source: "google",
    });

    const hit: SearchHit = {
      id: "f2",
      score: 1,
      name: "Hit.mp4",
      isFolder: false,
      title: "Hit",
      artist: null,
      parentId: "root",
      mimeType: "video/mp4",
      createdTime: "2024-04-04T00:00:00.000Z",
      durationSecs: 90,
    };
    const hitItem = filterableItemFromSearchHit(hit, {
      inLibrary: true,
      source: "shared",
    });
    expect(hitItem).toMatchObject({
      id: "f2",
      name: "Hit.mp4",
      extension: "mp4",
      mediaKind: "video",
      source: "shared",
      addedAt: "2024-04-04T00:00:00.000Z",
      durationSecs: 90,
      inLibrary: true,
    });
  });

  it("maps MiniSearch stored fields defensively", () => {
    const item = filterableItemFromStoredFields(
      {
        name: "Stored.mp3",
        isFolder: false,
        mimeType: "audio/mpeg",
        title: "Stored",
        playCount: 5,
        watched: true,
        sourceKind: "telegram",
        createdTime: "2024-03-03T00:00:00.000Z",
        codec: "flac",
        videoWidth: 1280,
        videoHeight: 720,
        hasSubtitle: false,
      },
      "stored-1",
      { inLibrary: true },
    );
    expect(item).toMatchObject({
      id: "stored-1",
      name: "Stored.mp3",
      title: "Stored",
      extension: "mp3",
      playCount: 5,
      watched: true,
      source: "telegram",
      addedAt: "2024-03-03T00:00:00.000Z",
      codec: "flac",
      videoWidth: 1280,
      videoHeight: 720,
      hasSubtitle: false,
    });
    const empty = filterableItemFromStoredFields(undefined, "x");
    expect(empty.id).toBe("x");
    expect(empty.playCount).toBeUndefined();
  });

  it("collects available filter values with counts", () => {
    const items = [
      filterableItemFromDriveFile(makeFile("a", "A.mp3"), {
        source: "google",
        rootId: "root",
        rootName: "Library",
        inLibrary: true,
      }),
      filterableItemFromDriveFile(makeFile("b", "B.flac"), {
        source: "google",
        rootId: "root",
        rootName: "Library",
        inLibrary: true,
      }),
      filterableItemFromDriveFile(makeFile("c", "C.mp3"), {
        source: "shared",
        rootId: "sroot",
        rootName: "Shared",
        inLibrary: true,
      }),
    ];
    const values = collectAvailableFilterValues(items);
    expect(values.source).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "drive", count: 2 }),
        expect.objectContaining({ value: "shared", count: 1 }),
      ]),
    );
    expect(values.root).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Library", count: 2 }),
        expect.objectContaining({ value: "Shared", count: 1 }),
      ]),
    );
    expect(values.type).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "mp3", count: 2 }),
        expect.objectContaining({ value: "flac", count: 1 }),
      ]),
    );
  });

  it("counts unknown values with the evaluator predicate while keeping false/zero known", () => {
    const base = filterableItemFromDriveFile(makeFile("a", "A.mp3"), {
      source: "google",
      rootId: "root",
      rootName: "Library",
      inLibrary: true,
    });
    const known = {
      ...filterableItemFromDriveFile(makeFile("b", "B.flac"), {
        source: "google",
        rootId: "root",
        rootName: "Library",
        inLibrary: true,
      }),
      artist: "Known Artist",
      year: 2024,
      watched: false,
      playCount: 0,
      hasCover: false,
    };
    const values = collectAvailableFilterValues([base, known]);
    expect(values.artist).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Known Artist", count: 1 }),
        expect.objectContaining({ value: "unknown", count: 1 }),
      ]),
    );
    expect(values.year).toEqual([
      expect.objectContaining({ value: "unknown", count: 1 }),
    ]);
    expect(values.watched).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "false", count: 1 }),
        expect.objectContaining({ value: "unknown", count: 1 }),
      ]),
    );
    expect(values.cover).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "false", count: 1 }),
        expect.objectContaining({ value: "unknown", count: 1 }),
      ]),
    );
    // scope is known for library items (known-empty is not unknown).
    expect(values.scope).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "library", count: 2 }),
      ]),
    );
    expect(values.scope).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: "unknown" })]),
    );
  });
});

function makeFile(id: string, name: string): DriveFile {
  return {
    id,
    name,
    mimeType: "audio/mpeg",
    parentId: "root",
    trashed: false,
    isFolder: false,
    userEmail: "default",
  };
}
