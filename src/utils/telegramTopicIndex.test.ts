import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/db";
import type { TelegramForumTopic } from "./telegram";
import {
  countTelegramTopicTracks,
  getTelegramTopic,
  getTelegramTopicScanState,
  listTelegramTopicTracks,
  listTelegramTopics,
  saveTelegramTopicScanState,
  saveTelegramTopics,
  saveTelegramTracks,
  wipeTelegramAccountData,
} from "./telegramIndex";

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT_A = "telegram:1";
const ACCOUNT_B = "telegram:2";
const PEER = "-1009";

function topic(
  id: number,
  overrides: Partial<TelegramForumTopic> = {},
): TelegramForumTopic {
  return {
    id,
    title: `Topic ${String(id)}`,
    iconColor: null,
    iconEmojiId: null,
    closed: false,
    hidden: false,
    ...overrides,
  };
}

function track(
  messageId: number,
  topicId: number | null,
  overrides: Record<string, unknown> = {},
) {
  return {
    peerId: PEER,
    messageId,
    title: `Song ${String(messageId)}`,
    performer: "Artist",
    durationSecs: 100,
    fileName: `song-${String(messageId)}.mp3`,
    fileSize: 1024,
    topicId,
    modifiedTime: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("telegram topic index", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
  });

  it("adds the General topic id 1 fallback when the backend omits it", async () => {
    const saved = await saveTelegramTopics(ACCOUNT_A, PEER, [
      topic(77, { title: "NHAC TET" }),
    ]);

    expect(saved.map((row) => [row.topicId, row.title])).toEqual([
      [1, "General"],
      [77, "NHAC TET"],
    ]);
    const rows = await listTelegramTopics(ACCOUNT_A, PEER);
    expect(rows.map((row) => row.topicId)).toEqual([1, 77]);
    expect(rows[0]).toMatchObject({
      accountId: ACCOUNT_A,
      peerId: PEER,
      topicId: 1,
      title: "General",
      closed: false,
      hidden: false,
      deleted: false,
    });
  });

  it("upserts topics by account+peer+topic: rename/closed/hidden update in place without duplicates", async () => {
    await saveTelegramTopics(ACCOUNT_A, PEER, [
      topic(1, { title: "General" }),
      topic(5, { title: "Old name", closed: false, hidden: false }),
    ]);

    const next = await saveTelegramTopics(ACCOUNT_A, PEER, [
      topic(1, { title: "General" }),
      topic(5, { title: "New name", closed: true, hidden: true }),
    ]);
    expect(next).toHaveLength(2);
    expect(await db.telegramTopics.count()).toBe(2);

    const updated = await listTelegramTopics(ACCOUNT_A, PEER);
    expect(updated.find((row) => row.topicId === 5)).toMatchObject({
      title: "New name",
      closed: true,
      hidden: true,
      deleted: false,
    });
  });

  it("hides a deleted topic on rescan while keeping its tracks and title lookup, and reactivates on return", async () => {
    await saveTelegramTopics(ACCOUNT_A, PEER, [
      topic(1, { title: "General" }),
      topic(5, { title: "Removed topic" }),
    ]);
    await saveTelegramTracks(ACCOUNT_A, PEER, [
      track(10, 5, { title: "Kept track" }),
      track(11, 1, { title: "General track" }),
    ]);

    await saveTelegramTopics(ACCOUNT_A, PEER, [topic(1, { title: "General" })]);

    const active = await listTelegramTopics(ACCOUNT_A, PEER);
    expect(active.map((row) => row.topicId)).toEqual([1]);
    const deletedRow = await getTelegramTopic(ACCOUNT_A, PEER, 5);
    expect(deletedRow).toMatchObject({
      topicId: 5,
      title: "Removed topic",
      deleted: true,
    });
    // Tracks are never deleted by a topic rescan.
    expect(await listTelegramTopicTracks(ACCOUNT_A, PEER, 5)).toHaveLength(1);
    expect(await db.telegramTracks.count()).toBe(2);

    // Reappearing topic is restored in place, still no duplicate rows.
    const restored = await saveTelegramTopics(ACCOUNT_A, PEER, [
      topic(1, { title: "General" }),
      topic(5, { title: "Back again" }),
    ]);
    expect(restored.find((row) => row.topicId === 5)).toMatchObject({
      title: "Back again",
      deleted: false,
    });
    expect(await db.telegramTopics.count()).toBe(2);
  });

  it("isolates topic tracks and per-topic scan state by account+peer+topic", async () => {
    await saveTelegramTracks(ACCOUNT_A, PEER, [
      track(1, 1, { title: "Topic one" }),
      track(2, 7, { title: "Topic seven" }),
    ]);
    await saveTelegramTracks(ACCOUNT_B, PEER, [
      track(3, 1, { title: "Other account" }),
    ]);

    expect(
      (await listTelegramTopicTracks(ACCOUNT_A, PEER, 1)).map((r) => r.title),
    ).toEqual(["Topic one"]);
    expect(
      (await listTelegramTopicTracks(ACCOUNT_A, PEER, 7)).map((r) => r.title),
    ).toEqual(["Topic seven"]);
    expect(await countTelegramTopicTracks(ACCOUNT_A, PEER, 1)).toBe(1);
    expect(await countTelegramTopicTracks(ACCOUNT_A, PEER, 9)).toBe(0);

    await saveTelegramTopicScanState({
      accountId: ACCOUNT_A,
      peerId: PEER,
      topicId: 1,
      initialComplete: true,
      highestMessageId: 100,
      nextOffsetId: null,
      updatedAt: 1,
    });
    await saveTelegramTopicScanState({
      accountId: ACCOUNT_A,
      peerId: PEER,
      topicId: 7,
      initialComplete: false,
      highestMessageId: 40,
      nextOffsetId: 40,
      updatedAt: 2,
    });

    expect(await getTelegramTopicScanState(ACCOUNT_A, PEER, 1)).toMatchObject({
      initialComplete: true,
      highestMessageId: 100,
    });
    expect(await getTelegramTopicScanState(ACCOUNT_A, PEER, 7)).toMatchObject({
      initialComplete: false,
      highestMessageId: 40,
      nextOffsetId: 40,
    });
    expect(await getTelegramTopicScanState(ACCOUNT_B, PEER, 1)).toBeNull();
  });

  it("wipes only the requested account's Telegram rows on cleanup", async () => {
    await saveTelegramTopics(ACCOUNT_A, PEER, [topic(1)]);
    await saveTelegramTopics(ACCOUNT_B, PEER, [topic(1)]);
    await saveTelegramTracks(ACCOUNT_A, PEER, [track(1, 1)]);
    await saveTelegramTracks(ACCOUNT_B, PEER, [track(1, 1)]);
    await saveTelegramTopicScanState({
      accountId: ACCOUNT_A,
      peerId: PEER,
      topicId: 1,
      initialComplete: true,
      highestMessageId: 1,
      nextOffsetId: null,
      updatedAt: 1,
    });
    await saveTelegramTopicScanState({
      accountId: ACCOUNT_B,
      peerId: PEER,
      topicId: 1,
      initialComplete: true,
      highestMessageId: 1,
      nextOffsetId: null,
      updatedAt: 1,
    });

    await wipeTelegramAccountData(ACCOUNT_A);

    expect(
      await db.telegramTopics.where("accountId").equals(ACCOUNT_A).count(),
    ).toBe(0);
    expect(
      await db.telegramTracks.where("accountId").equals(ACCOUNT_A).count(),
    ).toBe(0);
    expect(
      await db.telegramTopicScans.where("accountId").equals(ACCOUNT_A).count(),
    ).toBe(0);
    expect(
      await db.telegramTopics.where("accountId").equals(ACCOUNT_B).count(),
    ).toBe(1);
    expect(
      await db.telegramTracks.where("accountId").equals(ACCOUNT_B).count(),
    ).toBe(1);
  });
});
