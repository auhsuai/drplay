import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/db";
import type { TelegramManifestRow, TelegramTrackRow } from "../db/db";
import type { TelegramManifestItem } from "./telegram";
import { normalizeManifestPage } from "./telegram/normalize";
import {
  countManifestParts,
  isTelegramManifestTrackId,
  isTelegramPartFileName,
  manifestSummary,
  mapTelegramManifestRow,
  stripManifestFileSuffix,
  telegramManifestTrackId,
} from "./telegramManifest";
import {
  listTelegramManifestPartMessageIds,
  listTelegramManifests,
  listTelegramTopicManifests,
  saveTelegramManifests,
} from "./telegramManifestIndex";
import {
  listTelegramTopicTracks,
  listTelegramTracks,
  saveTelegramTracks,
} from "./telegramIndex";

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "telegram:42";
const PEER = "-1001";

function manifestItem(
  messageId: number,
  overrides: Partial<TelegramManifestItem> = {},
): TelegramManifestItem {
  return {
    peerId: PEER,
    messageId,
    topicId: null,
    fileName: "movie.mkv.drplay-manifest.json",
    modifiedTime: "2025-01-01T00:00:00.000Z",
    status: "ok",
    errorCode: null,
    errorDetail: null,
    originalName: "movie.mkv",
    totalSize: 30,
    mimeType: "video/x-matroska",
    sha256: "a".repeat(64),
    manifestPeerId: "self",
    manifestTopicId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    parts: [
      {
        index: 1,
        fileName: "movie.mkv.001",
        size: 10,
        sha256: "b".repeat(64),
        messageId: 50,
        status: "ok",
        reason: null,
      },
      {
        index: 2,
        fileName: "movie.mkv.002",
        size: 20,
        sha256: "c".repeat(64),
        messageId: 51,
        status: "ok",
        reason: null,
      },
    ],
    partMessageIds: [50, 51],
    ...overrides,
  };
}

function trackRow(
  messageId: number,
  overrides: Partial<TelegramTrackRow> = {},
): TelegramTrackRow {
  return {
    accountId: ACCOUNT,
    peerId: PEER,
    messageId,
    title: `Song ${String(messageId)}`,
    performer: "Artist",
    durationSecs: 120,
    fileName: `song-${String(messageId)}.mp3`,
    fileSize: 1024,
    indexedAt: 1,
    ...overrides,
  };
}

describe("telegramManifestIndex", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("saves, lists and scopes manifests by account, peer and topic", async () => {
    const saved = await saveTelegramManifests(ACCOUNT, PEER, [
      manifestItem(77),
      manifestItem(78, { topicId: 7 }),
    ]);
    expect(saved).toBe(2);

    const rows = await listTelegramManifests(ACCOUNT, PEER);
    expect(rows.map((row) => row.messageId)).toEqual([77, 78]);
    expect(rows[0]).toMatchObject({
      accountId: ACCOUNT,
      peerId: PEER,
      messageId: 77,
      status: "ok",
      totalSize: 30,
      originalName: "movie.mkv",
      partMessageIds: [50, 51],
    });
    expect(rows[0]?.parts.map((part) => [part.messageId, part.status])).toEqual([
      [50, "ok"],
      [51, "ok"],
    ]);

    expect(
      (await listTelegramTopicManifests(ACCOUNT, PEER, 7)).map(
        (row) => row.messageId,
      ),
    ).toEqual([78]);
    expect(await listTelegramManifests("telegram:99", PEER)).toEqual([]);
    expect(
      (await listTelegramManifestPartMessageIds(ACCOUNT, PEER)).size,
    ).toBe(2);
  });

  it("updates status on rescan and never deletes other manifest rows", async () => {
    await saveTelegramManifests(ACCOUNT, PEER, [
      manifestItem(77),
      manifestItem(78, {
        status: "invalid",
        errorCode: "invalid_json",
        parts: [],
        partMessageIds: [],
      }),
    ]);

    await saveTelegramManifests(ACCOUNT, PEER, [
      manifestItem(77, {
        status: "incomplete",
        parts: [
          {
            index: 1,
            fileName: "movie.mkv.001",
            size: 10,
            sha256: "b".repeat(64),
            messageId: 50,
            status: "ok",
            reason: null,
          },
          {
            index: 2,
            fileName: "movie.mkv.002",
            size: 20,
            sha256: "c".repeat(64),
            messageId: 51,
            status: "missing",
            reason: "not_found",
          },
        ],
      }),
    ]);

    const rows = await listTelegramManifests(ACCOUNT, PEER);
    expect(rows.map((row) => row.messageId)).toEqual([77, 78]);
    expect(rows.find((row) => row.messageId === 77)).toMatchObject({
      status: "incomplete",
    });
    expect(
      rows.find((row) => row.messageId === 77)?.parts[1],
    ).toMatchObject({ status: "missing", reason: "not_found" });
    // The previously cached broken manifest is still there.
    expect(rows.find((row) => row.messageId === 78)).toMatchObject({
      status: "invalid",
      errorCode: "invalid_json",
    });
  });

  it("keeps part rows out of listTelegramTracks without deleting DB rows", async () => {
    await saveTelegramManifests(ACCOUNT, PEER, [manifestItem(77)]);
    // Old/broken data: a part-named row AND a row referenced only by id.
    await db.telegramTracks.bulkPut([
      trackRow(1),
      trackRow(2, { topicId: 7 }),
      trackRow(50, { fileName: "movie.mkv.001" }),
      trackRow(51, { fileName: "mystery-audio.mp3" }),
      trackRow(52, { fileName: "old.mkv.002", topicId: 7 }),
    ]);

    const rows = await listTelegramTracks(ACCOUNT, PEER);
    expect(rows.map((row) => row.messageId)).toEqual([1, 2]);
    // Nothing was deleted from the database.
    expect(await db.telegramTracks.count()).toBe(5);

    const topicRows = await listTelegramTopicTracks(ACCOUNT, PEER, 7);
    expect(topicRows.map((row) => row.messageId)).toEqual([2]);

    // New saves skip part-named tracks entirely, but keep normal tracks.
    const saved = await saveTelegramTracks(ACCOUNT, PEER, [
      {
        peerId: PEER,
        messageId: 60,
        title: "Part",
        performer: "",
        durationSecs: 1,
        fileName: "movie.mkv.003",
        fileSize: 10,
        topicId: null,
        modifiedTime: null,
      },
      {
        peerId: PEER,
        messageId: 61,
        title: "Song",
        performer: "",
        durationSecs: 1,
        fileName: "real.mp3",
        fileSize: 10,
        topicId: null,
        modifiedTime: null,
      },
    ]);
    expect(saved).toBe(1);
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((row) => row.messageId),
    ).toEqual([1, 2, 61]);
  });
});

describe("telegram manifest mapping", () => {
  it("maps a manifest row into one movie display item", () => {
    const row: TelegramManifestRow = {
      accountId: ACCOUNT,
      peerId: PEER,
      messageId: 77,
      topicId: 7,
      fileName: "movie.mkv.drplay-manifest.json",
      status: "incomplete",
      errorCode: "something",
      originalName: "movie.mkv",
      totalSize: 30,
      modifiedTime: "2025-01-01T00:00:00.000Z",
      parts: [
        {
          index: 1,
          fileName: "movie.mkv.001",
          size: 10,
          sha256: "b".repeat(64),
          messageId: 50,
          status: "missing",
          reason: "not_found",
        },
        {
          index: 2,
          fileName: "movie.mkv.002",
          size: 20,
          sha256: "c".repeat(64),
          messageId: 51,
          status: "corrupt",
          reason: "size_mismatch",
        },
      ],
      partMessageIds: [50, 51],
      indexedAt: 1,
    };
    const display = mapTelegramManifestRow(row);
    expect(display).toMatchObject({
      id: telegramManifestTrackId(PEER, 77),
      title: "movie.mkv",
      originalName: "movie.mkv",
      size: 30,
      rootId: `telegram-${PEER}`,
      topicId: 7,
      status: "incomplete",
    });
    expect(isTelegramManifestTrackId(display.id)).toBe(true);
    expect(isTelegramManifestTrackId(`${PEER}:77`)).toBe(false);
    expect(display.counts).toEqual({
      partCount: 2,
      okCount: 0,
      missingCount: 1,
      corruptCount: 1,
    });
    expect(manifestSummary(row)).toMatchObject({
      status: "incomplete",
      partCount: 2,
      missingCount: 1,
      corruptCount: 1,
    });
  });

  it("derives the title from the manifest file name when originalName is absent", () => {
    expect(stripManifestFileSuffix("Movie.MKV.drplay-manifest.json")).toBe(
      "Movie.MKV",
    );
    const row: TelegramManifestRow = {
      accountId: ACCOUNT,
      peerId: PEER,
      messageId: 3,
      topicId: null,
      fileName: "clip.mp4.drplay-manifest.json",
      status: "invalid",
      errorCode: "invalid_json",
      totalSize: 0,
      parts: [],
      partMessageIds: [],
      indexedAt: 1,
    };
    const display = mapTelegramManifestRow(row);
    expect(display.title).toBe("clip.mp4");
    expect(display.size).toBeUndefined();
    expect(display.errorCode).toBe("invalid_json");
    expect(countManifestParts([])).toEqual({
      partCount: 0,
      okCount: 0,
      missingCount: 0,
      corruptCount: 0,
    });
  });

  it("detects part file names and normalizes manifest pages", () => {
    expect(isTelegramPartFileName("movie.mkv.001")).toBe(true);
    expect(isTelegramPartFileName("movie.mkv.12")).toBe(false);
    expect(isTelegramPartFileName("song.mp3")).toBe(false);

    const page = normalizeManifestPage({
      manifests: [
        {
          peerId: PEER,
          messageId: 77,
          fileName: "movie.mkv.drplay-manifest.json",
          status: "weird",
          parts: [
            {
              index: 1,
              fileName: "movie.mkv.001",
              size: 10,
              sha256: "b".repeat(64),
              messageId: 50,
              status: "nope",
            },
          ],
          partMessageIds: [50, 50, -1],
        },
      ],
      nextOffsetId: 32,
    });
    expect(page.nextOffsetId).toBe(32);
    expect(page.manifests).toHaveLength(1);
    expect(page.manifests[0]).toMatchObject({
      status: "invalid",
      originalName: null,
      totalSize: 0,
      manifestTopicId: null,
    });
    expect(page.manifests[0]?.parts[0]).toMatchObject({
      status: "corrupt",
      reason: null,
    });
    expect(page.manifests[0]?.partMessageIds).toEqual([50]);
    expect(normalizeManifestPage("bad")).toEqual({
      manifests: [],
      nextOffsetId: null,
    });
  });

  it("normalizes mediaTracks returned by the document pass", () => {
    const page = normalizeManifestPage({
      manifests: [],
      mediaTracks: [
        {
          peerId: PEER,
          messageId: 42,
          title: "One Piece_0001.mkv",
          performer: "",
          durationSecs: 0,
          fileName: "One Piece_0001.mkv",
          fileSize: 310_000_000,
          topicId: 7,
          modifiedTime: 1700000000,
          mimeType: "video/x-matroska",
        },
      ],
      nextOffsetId: null,
    });
    expect(page.mediaTracks).toHaveLength(1);
    expect(page.mediaTracks?.[0]).toMatchObject({
      peerId: PEER,
      messageId: 42,
      fileName: "One Piece_0001.mkv",
      fileSize: 310_000_000,
      topicId: 7,
      mimeType: "video/x-matroska",
    });
  });
});
