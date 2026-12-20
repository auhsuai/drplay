import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/db";
import type { TelegramAudioTrack } from "./telegram";
import {
  countTelegramTracks,
  getTelegramScanState,
  listTelegramTracks,
  saveTelegramScanState,
  saveTelegramTracks,
} from "./telegramIndex";

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT_A = "telegram:1";
const ACCOUNT_B = "telegram:2";
const PEER = "-1001";

function track(
  messageId: number,
  overrides: Partial<TelegramAudioTrack> = {},
): TelegramAudioTrack {
  return {
    peerId: PEER,
    messageId,
    title: `Song ${String(messageId)}`,
    performer: "Artist",
    durationSecs: 120,
    fileName: `song-${String(messageId)}.mp3`,
    fileSize: 1024,
    topicId: null,
    modifiedTime: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("telegramIndex", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("saves tracks deduped by message identity and overwrites metadata in place", async () => {
    const first = await saveTelegramTracks(ACCOUNT_A, PEER, [
      track(3),
      track(1),
      track(3, { title: "Latest duplicate wins" }),
    ]);
    expect(first).toBe(2);

    const rows = await listTelegramTracks(ACCOUNT_A, PEER);
    // Stable ascending messageId ordering.
    expect(rows.map((row) => row.messageId)).toEqual([1, 3]);
    expect(rows.find((row) => row.messageId === 3)?.title).toBe(
      "Latest duplicate wins",
    );
    expect(await countTelegramTracks(ACCOUNT_A, PEER)).toBe(2);

    // Same identity overwrites metadata instead of adding a second row.
    const second = await saveTelegramTracks(ACCOUNT_A, PEER, [
      track(3, { title: "Updated" }),
    ]);
    expect(second).toBe(1);
    const updated = await listTelegramTracks(ACCOUNT_A, PEER);
    expect(updated).toHaveLength(2);
    expect(updated.find((row) => row.messageId === 3)?.title).toBe("Updated");
    expect(
      updated.find((row) => row.messageId === 3)?.indexedAt,
    ).toBeGreaterThan(0);
  });

  it("uses the requested peerId as the scope of every saved row", async () => {
    await saveTelegramTracks(ACCOUNT_A, PEER, [track(1, { peerId: "-9999" })]);
    const rows = await listTelegramTracks(ACCOUNT_A, PEER);
    expect(rows.map((row) => row.peerId)).toEqual([PEER]);
  });

  it("isolates tracks strictly by accountId and peerId", async () => {
    await saveTelegramTracks(ACCOUNT_A, PEER, [track(1), track(2)]);
    await saveTelegramTracks(ACCOUNT_B, PEER, [track(2, { title: "B only" })]);
    await saveTelegramTracks(ACCOUNT_A, "-2002", [
      track(2, { title: "Other peer" }),
    ]);

    expect(
      (await listTelegramTracks(ACCOUNT_A, PEER)).map((row) => row.messageId),
    ).toEqual([1, 2]);
    const bRows = await listTelegramTracks(ACCOUNT_B, PEER);
    expect(bRows).toHaveLength(1);
    expect(bRows[0]?.title).toBe("B only");
    expect(
      (await listTelegramTracks(ACCOUNT_A, "-2002")).map((row) => row.title),
    ).toEqual(["Other peer"]);
    expect(await countTelegramTracks(ACCOUNT_B, "-2002")).toBe(0);
  });

  it("roundtrips account-scoped scan state and returns null when missing", async () => {
    expect(await getTelegramScanState(ACCOUNT_A, PEER)).toBeNull();
    const state = {
      accountId: ACCOUNT_A,
      peerId: PEER,
      initialComplete: false,
      highestMessageId: 42,
      nextOffsetId: 42,
      updatedAt: 1000,
    };
    await saveTelegramScanState(state);
    expect(await getTelegramScanState(ACCOUNT_A, PEER)).toEqual(state);
    expect(await getTelegramScanState(ACCOUNT_B, PEER)).toBeNull();
  });

  it("does nothing for an empty track list", async () => {
    expect(await saveTelegramTracks(ACCOUNT_A, PEER, [])).toBe(0);
    expect(await listTelegramTracks(ACCOUNT_A, PEER)).toEqual([]);
    expect(db.telegramTracks).toBeDefined();
  });

  it("stores modifiedTime and backfills it on rescan for existing rows", async () => {
    await saveTelegramTracks(ACCOUNT_A, PEER, [
      track(1, { modifiedTime: null }),
      track(2, { modifiedTime: "2024-01-01T00:00:00.000Z" }),
    ]);
    let rows = await listTelegramTracks(ACCOUNT_A, PEER);
    expect(
      rows.find((row) => row.messageId === 1)?.modifiedTime,
    ).toBeUndefined();
    expect(rows.find((row) => row.messageId === 2)?.modifiedTime).toBe(
      "2024-01-01T00:00:00.000Z",
    );

    // Rescan returns the previously missing date and an edited date for row 2.
    await saveTelegramTracks(ACCOUNT_A, PEER, [
      track(1, { modifiedTime: "2025-02-03T04:05:06.000Z" }),
      track(2, { modifiedTime: "2025-03-03T00:00:00.000Z" }),
    ]);
    rows = await listTelegramTracks(ACCOUNT_A, PEER);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.messageId === 1)?.modifiedTime).toBe(
      "2025-02-03T04:05:06.000Z",
    );
    expect(rows.find((row) => row.messageId === 2)?.modifiedTime).toBe(
      "2025-03-03T00:00:00.000Z",
    );
  });
});
