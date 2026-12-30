import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TelegramManifestItem, TelegramManifestPage } from "./telegram";
import { TelegramCommandError } from "./telegram";
import { listTelegramManifests } from "./telegramManifestIndex";
import { listTelegramTracks } from "./telegramIndex";
import { scanTelegramChannel } from "./telegramScanner";
import {
  ACCOUNT,
  DB_NAME,
  PEER,
  makeSleep,
  page as audioPage,
  track,
} from "./telegramScanner.testUtils";

function manifest(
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
    ],
    partMessageIds: [50],
    ...overrides,
  };
}

function manifestPage(
  manifests: TelegramManifestItem[],
  nextOffsetId: number | null,
  mediaTracks?: import("./telegram").TelegramAudioTrack[],
): TelegramManifestPage {
  return mediaTracks === undefined
    ? { manifests, nextOffsetId }
    : { manifests, mediaTracks, nextOffsetId };
}

describe("telegramScanner manifest pass", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("stores manifests after audio, hides referenced parts and keeps the movie as one item", async () => {
    const manifestCalls: Array<{
      peerId: string;
      offsetId?: number | null;
      topicId?: number | null;
    }> = [];
    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage: () =>
        Promise.resolve(
          audioPage(
            [
              track(1),
              track(50, { fileName: "movie.mkv.001" }),
              track(51, { fileName: "weird-but-referenced.mp3" }),
            ],
            null,
          ),
        ),
      fetchManifestPage: (peerId, opts) => {
        manifestCalls.push({ peerId, ...opts });
        return Promise.resolve(
          manifestPage(
            [
              manifest(77, {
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
                partMessageIds: [50, 51],
              }),
            ],
            null,
          ),
        );
      },
      sleep: makeSleep().sleep,
      shouldPause: () => false,
      pageDelayMs: 0,
    });

    expect(result).toBe("done");
    expect(manifestCalls).toEqual([
      { peerId: PEER, offsetId: null, minId: null },
    ]);
    const manifests = await listTelegramManifests(ACCOUNT, PEER);
    expect(manifests).toHaveLength(1);
    expect(manifests[0]).toMatchObject({
      messageId: 77,
      status: "incomplete",
      originalName: "movie.mkv",
    });
    // Only the normal track remains visible; parts are hidden, not deleted.
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((row) => row.messageId),
    ).toEqual([1]);
  });

  it("paginates manifest pages and applies the topic id to topic scans", async () => {
    const seen: Array<number | null | undefined> = [];
    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 7,
      fetchPage: () =>
        Promise.resolve(audioPage([track(1, { topicId: 7 })], null)),
      fetchManifestPage: (_peerId, opts) => {
        seen.push(opts.offsetId);
        if (opts.offsetId == null) {
          return Promise.resolve(
            manifestPage([manifest(77, { topicId: null })], 70),
          );
        }
        return Promise.resolve(
          manifestPage([manifest(78, { topicId: 7 })], null),
        );
      },
      sleep: makeSleep().sleep,
      shouldPause: () => false,
      pageDelayMs: 0,
    });
    expect(seen).toEqual([null, 70]);
    const manifests = await listTelegramManifests(ACCOUNT, PEER);
    expect(manifests.map((row) => [row.messageId, row.topicId])).toEqual([
      [77, 7],
      [78, 7],
    ]);
  });

  it("rescan updates the manifest status in place without dropping old rows", async () => {
    let status: TelegramManifestItem["status"] = "ok";
    const run = () =>
      scanTelegramChannel({
        accountId: ACCOUNT,
        peerId: PEER,
        fetchPage: () => Promise.resolve(audioPage([track(1)], null)),
        fetchManifestPage: () =>
          Promise.resolve(manifestPage([manifest(77, { status })], null)),
        sleep: makeSleep().sleep,
        shouldPause: () => false,
        pageDelayMs: 0,
      });
    await run();
    status = "incomplete";
    await run();
    const manifests = await listTelegramManifests(ACCOUNT, PEER);
    expect(manifests).toHaveLength(1);
    expect(manifests[0]?.status).toBe("incomplete");
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((row) => row.messageId),
    ).toEqual([1]);
  });

  it("a manifest scan failure never crashes the audio scan", async () => {
    const result = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage: () => Promise.resolve(audioPage([track(1)], null)),
      fetchManifestPage: () =>
        Promise.reject(new TelegramCommandError("restart_required")),
      sleep: makeSleep().sleep,
      shouldPause: () => false,
      pageDelayMs: 0,
      maxTransientRetries: 0,
    });
    expect(result).toBe("done");
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((row) => row.messageId),
    ).toEqual([1]);
  });

  it("stops after the bounded manifest page cap", async () => {
    let calls = 0;
    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage: () => Promise.resolve(audioPage([track(1)], null)),
      fetchManifestPage: () => {
        calls += 1;
        return Promise.resolve(manifestPage([], 60 - calls));
      },
      maxManifestPages: 2,
      sleep: makeSleep().sleep,
      shouldPause: () => false,
      pageDelayMs: 0,
    });
    expect(calls).toBe(2);
  });

  it("indexes video/audio documents from the document pass, dedupes with the music pass and keeps old rows on rescan", async () => {
    const sharedAudio = track(10, { fileName: "song-10.mp3" });
    const videoTrack = track(11, {
      title: "One Piece_0001_HD.mkv",
      performer: "",
      durationSecs: 0,
      fileName: "One Piece_0001_HD.mkv",
      fileSize: 310_000_000,
      mimeType: "video/x-matroska",
    });

    const saved = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage: () =>
        Promise.resolve(audioPage([track(1), sharedAudio], null)),
      fetchManifestPage: () =>
        Promise.resolve(manifestPage([manifest(77)], null, [
          videoTrack,
          sharedAudio,
        ])),
      sleep: makeSleep().sleep,
      shouldPause: () => false,
      pageDelayMs: 0,
    });
    expect(saved).toBe("done");

    const rows = await listTelegramTracks(ACCOUNT, PEER);
    expect(rows.map((row) => row.messageId)).toEqual([1, 10, 11]);
    expect(rows.filter((row) => row.messageId === 10)).toHaveLength(1);
    const video = rows.find((row) => row.messageId === 11);
    expect(video).toMatchObject({
      title: "One Piece_0001_HD.mkv",
      fileName: "One Piece_0001_HD.mkv",
      fileSize: 310_000_000,
    });

    // A later scan that returns no media documents must not delete the rows.
    const rescanned = await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      fetchPage: () => Promise.resolve(audioPage([], null)),
      fetchManifestPage: () => Promise.resolve(manifestPage([manifest(77)], null)),
      sleep: makeSleep().sleep,
      shouldPause: () => false,
      pageDelayMs: 0,
    });
    expect(rescanned).toBe("done");
    expect(
      (await listTelegramTracks(ACCOUNT, PEER)).map((row) => row.messageId),
    ).toEqual([1, 10, 11]);
  });

  it("attaches the topic id to media document tracks on topic scans", async () => {
    await scanTelegramChannel({
      accountId: ACCOUNT,
      peerId: PEER,
      topicId: 7,
      fetchPage: () => Promise.resolve(audioPage([], null)),
      fetchManifestPage: () =>
        Promise.resolve(
          manifestPage(
            [],
            null,
            [
              track(21, {
                title: "One Piece_0001.mkv",
                fileName: "One Piece_0001.mkv",
                performer: "",
                durationSecs: 0,
                fileSize: 310_000_000,
                topicId: null,
              }),
            ],
          ),
        ),
      sleep: makeSleep().sleep,
      shouldPause: () => false,
      pageDelayMs: 0,
    });
    const rows = await listTelegramTracks(ACCOUNT, PEER);
    expect(rows.map((row) => [row.messageId, row.topicId])).toEqual([[21, 7]]);
  });
});
