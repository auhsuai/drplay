import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type TelegramManifestRow, type TelegramTrackRow } from "../db/db";
import {
  applyTelegramManifestDelete,
  deleteTelegramManifest,
  normalizeManifestDeleteOutcome,
} from "./telegramManifestOps";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "telegram:42";
const PEER = "-1001";

function manifestRow(over: Partial<TelegramManifestRow> = {}): TelegramManifestRow {
  return {
    accountId: ACCOUNT,
    peerId: PEER,
    messageId: 77,
    topicId: null,
    fileName: "movie.mkv.drplay-manifest.json",
    status: "ok",
    originalName: "movie.mkv",
    totalSize: 30,
    parts: [
      {
        index: 1,
        fileName: "movie.mkv.001",
        size: 10,
        sha256: "b".repeat(64),
        messageId: 50,
        status: "ok",
      },
      {
        index: 2,
        fileName: "movie.mkv.002",
        size: 20,
        sha256: "c".repeat(64),
        messageId: 51,
        status: "ok",
      },
    ],
    partMessageIds: [50, 51],
    indexedAt: 1,
    ...over,
  };
}

function trackRow(messageId: number): TelegramTrackRow {
  return {
    accountId: ACCOUNT,
    peerId: PEER,
    messageId,
    title: `Track ${String(messageId)}`,
    performer: "",
    durationSecs: 10,
    fileName: `track-${String(messageId)}.mp3`,
    fileSize: 10,
    indexedAt: 1,
  };
}

beforeEach(async () => {
  invokeMock.mockReset();
  await Dexie.delete(DB_NAME);
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
});

describe("telegramManifestOps", () => {
  it("deleteTelegramManifest invokes the command with camelCase args and normalizes the outcome", async () => {
    invokeMock.mockResolvedValueOnce({
      deletedMessageIds: [50, 51, 77],
      failed: [],
      deletedCount: 3,
      totalCount: 3,
      partial: false,
    });
    const outcome = await deleteTelegramManifest(PEER, 77);
    expect(invokeMock).toHaveBeenCalledWith("telegram_delete_manifest", {
      peerId: PEER,
      manifestMessageId: 77,
    });
    expect(outcome).toEqual({
      deletedMessageIds: [50, 51, 77],
      failed: [],
      deletedCount: 3,
      totalCount: 3,
      partial: false,
    });
  });

  it("normalizes malformed delete responses defensively", () => {
    expect(
      normalizeManifestDeleteOutcome({
        deletedMessageIds: [77, -1, "x"],
        failed: [{ messageId: 50, code: "missing" }, { bad: true }],
      }),
    ).toEqual({
      deletedMessageIds: [77],
      failed: [{ messageId: 50, code: "missing" }],
      deletedCount: 1,
      totalCount: 2,
      partial: false,
    });
  });

  it("removes the manifest row and hidden part track rows after full deletion", async () => {
    await db.telegramManifests.put(manifestRow());
    await db.telegramTracks.bulkPut([trackRow(1), trackRow(50), trackRow(51)]);
    const outcome = normalizeManifestDeleteOutcome({
      deletedMessageIds: [50, 51, 77],
      failed: [],
      deletedCount: 3,
      totalCount: 3,
      partial: false,
    });
    const applied = await applyTelegramManifestDelete(
      ACCOUNT,
      manifestRow(),
      outcome,
    );
    expect(applied).toEqual({ removed: true, deletedPartIds: [50, 51] });
    expect(await db.telegramManifests.count()).toBe(0);
    expect(
      (await db.telegramTracks.toArray()).map((row) => row.messageId),
    ).toEqual([1]);
  });

  it("updates the manifest row instead of deleting it on a partial delete", async () => {
    await db.telegramManifests.put(manifestRow());
    await db.telegramTracks.bulkPut([trackRow(50), trackRow(51)]);
    const outcome = normalizeManifestDeleteOutcome({
      deletedMessageIds: [50],
      failed: [
        { messageId: 51, code: "server_error" },
        { messageId: 77, code: "server_error" },
      ],
      deletedCount: 1,
      totalCount: 3,
      partial: true,
    });
    const applied = await applyTelegramManifestDelete(
      ACCOUNT,
      manifestRow(),
      outcome,
    );
    expect(applied).toEqual({ removed: false, deletedPartIds: [50] });
    const rows = await db.telegramManifests.toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "incomplete",
      partMessageIds: [51],
    });
    expect(rows[0]?.parts.map((part) => part.messageId)).toEqual([51]);
    expect(
      (await db.telegramTracks.toArray()).map((row) => row.messageId),
    ).toEqual([51]);
  });

  it("treats missing parts as already gone and still removes the row when manifest is gone", async () => {
    await db.telegramManifests.put(manifestRow());
    const outcome = normalizeManifestDeleteOutcome({
      deletedMessageIds: [50, 77],
      failed: [{ messageId: 51, code: "missing" }],
      deletedCount: 2,
      totalCount: 3,
      partial: true,
    });
    const applied = await applyTelegramManifestDelete(
      ACCOUNT,
      manifestRow(),
      outcome,
    );
    expect(applied.removed).toBe(true);
    expect(await db.telegramManifests.count()).toBe(0);
  });
});
