// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type TelegramManifestRow, type TelegramTrackRow } from "../db/db";
import { useDriveListing } from "./useDriveListing";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";

const DB_NAME = "DrPlayDriveDB";
const ROOT_ID = "telegram--1001";
const PEER_ID = "-1001";
const ACCOUNT = "telegram:42";

function trackRow(messageId: number, fileName: string): TelegramTrackRow {
  return {
    accountId: ACCOUNT,
    peerId: PEER_ID,
    messageId,
    title: `Song ${String(messageId)}`,
    performer: "Artist",
    durationSecs: 120,
    fileName,
    fileSize: 1024,
    indexedAt: 1,
  };
}

function manifestRow(
  messageId: number,
  overrides: Partial<TelegramManifestRow> = {},
): TelegramManifestRow {
  return {
    accountId: ACCOUNT,
    peerId: PEER_ID,
    messageId,
    topicId: null,
    fileName: "movie.mkv.drplay-manifest.json",
    status: "ok",
    originalName: "movie.mkv",
    totalSize: 30,
    mimeType: "video/x-matroska",
    sha256: "a".repeat(64),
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
    ...overrides,
  };
}

function renderListing() {
  return renderHook(() =>
    useDriveListing({
      currentFolderId: ROOT_ID,
      currentFolderName: "Channel",
      sortOption: "name",
    }),
  );
}

describe("useDriveListing telegram manifests", () => {
  beforeEach(async () => {
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          {
            id: ROOT_ID,
            name: "Channel",
            source: "telegram",
            telegramPeerId: PEER_ID,
          },
        ],
      });
      useAuthStore.setState({ activeAccountId: ACCOUNT });
    });
  });

  afterEach(async () => {
    await Dexie.delete(DB_NAME);
    localStorage.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ activeAccountId: null });
    });
  });

  it("merges a manifest into one movie item and hides part track rows", async () => {
    await db.telegramTracks.bulkPut([
      trackRow(1, "song.mp3"),
      trackRow(50, "movie.mkv.001"),
      trackRow(51, "weird.mp3"),
    ]);
    await db.telegramManifests.put(manifestRow(77));

    const view = renderListing();
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const items = view.result.current.items;
    expect(items.map((item) => item.id).sort()).toEqual(
      ["-1001:1", "tgmanifest:-1001:77"].sort(),
    );
    expect(await db.telegramTracks.count()).toBe(3);

    const movie = items.find((item) => item.id === "tgmanifest:-1001:77");
    expect(movie).toMatchObject({
      title: "movie.mkv",
      isFolder: false,
      sourceKind: "telegram",
      size: 30,
      parentId: ROOT_ID,
      capabilities: { canDownload: true },
    });
    expect(movie?.trackInfo).toMatchObject({
      id: "tgmanifest:-1001:77",
      title: "movie.mkv",
      originalName: "movie.mkv",
      source: "telegram",
      size: 30,
      parentId: ROOT_ID,
      parentName: "Channel",
      telegramManifest: {
        peerId: PEER_ID,
        messageId: 77,
        status: "ok",
        partCount: 2,
        okCount: 2,
        missingCount: 0,
        corruptCount: 0,
      },
    });
    view.unmount();
  });

  it("carries incomplete and invalid manifest states onto the item", async () => {
    await db.telegramManifests.bulkPut([
      manifestRow(77, {
        status: "incomplete",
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
      }),
      manifestRow(78, {
        fileName: "broken.mp4.drplay-manifest.json",
        originalName: undefined,
        status: "invalid",
        errorCode: "invalid_json",
        parts: [],
        partMessageIds: [],
      }),
    ]);

    const view = renderListing();
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    const items = view.result.current.items;
    const incomplete = items.find(
      (item) => item.id === "tgmanifest:-1001:77",
    );
    expect(incomplete?.trackInfo?.telegramManifest).toMatchObject({
      status: "incomplete",
      missingCount: 1,
      corruptCount: 1,
    });
    const invalid = items.find((item) => item.id === "tgmanifest:-1001:78");
    expect(invalid?.title).toBe("broken.mp4");
    expect(invalid?.trackInfo?.telegramManifest).toMatchObject({
      status: "invalid",
      errorCode: "invalid_json",
    });
    view.unmount();
  });
});
