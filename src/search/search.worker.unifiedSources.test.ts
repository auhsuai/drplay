import { beforeEach, describe, expect, it } from "vitest";
import {
  handleSearchWorkerMessage,
  resetSearchWorkerState,
  type SearchQueryContext,
} from "./search.worker";
import type { TelegramTrackRow } from "../db/db";
import { makeFile, makeDeps, hitsOf } from "./search.worker.testUtils";

// Worker handler tests run in the vitest node environment: handleSearchWorkerMessage
// is pure-ish with injectable deps (db/build/query/post), so no real Worker and
// no fake-indexeddb are needed — mirrors proSync.worker.test.ts.
// Module-level rebuild state is reset per test via resetSearchWorkerState().

// Every query frame must carry a scope (fail-closed wire, FIX 1/B2).
// Drains the promise chain of one rebuild attempt (toArray -> build ->
// ensureFreshIndex .finally -> retry loop tick).

// ---- Unified multi-source search (own Drive + shared + Telegram) -----------
function makeTelegramRow(
  accountId: string,
  peerId: string,
  messageId: number,
  over: Partial<TelegramTrackRow> = {},
): TelegramTrackRow {
  return {
    accountId,
    peerId,
    messageId,
    title: `Telegram Song ${String(messageId)}`,
    performer: "TG Performer",
    durationSecs: 180,
    fileName: `tg-${String(messageId)}.mp3`,
    fileSize: 2048,
    indexedAt: 1,
    ...over,
  };
}

describe("search.worker unified Drive + shared + Telegram", () => {
  beforeEach(() => {
    resetSearchWorkerState();
  });

  it("M1. indexes mixed own Drive + shared + Telegram rows for the active account in one query", async () => {
    const deps = makeDeps({
      files: [
        makeFile("own-1", "Song own.mp3", {
          parentId: "root",
          userEmail: "me@x",
        }),
        makeFile("shared-1", "Song shared.mp3", {
          parentId: "shared-root",
          userEmail: "me@x",
        }),
      ],
      telegramRows: [
        makeTelegramRow("me@x", "-1001", 7, {
          title: "Song telegram",
          performer: "TG Artist",
          fileName: "song-tg.flac",
        }),
        makeTelegramRow("other@x", "-1001", 8, {
          title: "Song other account",
        }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 501,
        query: "song",
        limit: 20,
        userEmail: "me@x",
        context: {
          mode: "global",
          rootIds: ["root", "shared-root", "telegram--1001"],
          sortField: "name",
          sortDir: "asc",
          filterLanguage: "en",
        },
      },
      deps,
    );
    const hits = hitsOf(deps.posts);
    expect(hits.map((h) => h.id).sort()).toEqual(
      expect.arrayContaining(["own-1", "shared-1", "-1001:7"]),
    );
    expect(hits.map((h) => h.id)).not.toContain("-1001:8");
    const tg = hits.find((h) => h.id === "-1001:7");
    expect(tg).toMatchObject({
      title: "Song telegram",
      artist: "TG Artist",
      isFolder: false,
      parentId: "telegram--1001",
      sourceKind: "telegram",
      source: "telegram",
      peerId: "-1001",
      messageId: 7,
      durationSecs: 180,
      originalName: "song-tg.flac",
      size: 2048,
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
  });

  it("M2. Telegram-only account (no Drive rows/token) searches its own indexed tracks by title, performer and fileName", async () => {
    const deps = makeDeps({
      files: [],
      telegramRows: [
        makeTelegramRow("telegram:42", "-1001", 1, {
          title: "Alpha Telegram",
          performer: "Singer Name",
          fileName: "unique-file.flac",
        }),
        makeTelegramRow("telegram:42", "-1001", 2, {
          title: "Beta",
          performer: "Other",
          fileName: "beta.mp3",
        }),
      ],
    });
    const ctx: SearchQueryContext = {
      mode: "global",
      rootIds: ["telegram--1001"],
      sortField: "relevance",
      sortDir: "desc",
      filterLanguage: "en",
    };
    for (const [requestId, query, expectedId] of [
      [601, "alpha", "-1001:1"],
      [602, "singer", "-1001:1"],
      [603, "unique", "-1001:1"],
      [604, "beta", "-1001:2"],
    ] as const) {
      await handleSearchWorkerMessage(
        {
          type: "query",
          requestId,
          query,
          limit: 10,
          userEmail: "telegram:42",
          context: ctx,
        },
        deps,
      );
      const last = deps.posts[deps.posts.length - 1];
      if (last?.type !== "results") throw new Error("expected results");
      expect(last.hits.map((h) => h.id)).toEqual([expectedId]);
    }
  });

  it("M3. folder/recursive modes under a Telegram root include its direct tracks only", async () => {
    const deps = makeDeps({
      files: [],
      telegramRows: [
        makeTelegramRow("telegram:42", "-1001", 1, { title: "Song one" }),
        makeTelegramRow("telegram:42", "-1001", 2, { title: "Song two" }),
        makeTelegramRow("telegram:42", "-2002", 3, { title: "Song elsewhere" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 701,
        query: "song",
        limit: 10,
        userEmail: "telegram:42",
        context: {
          mode: "folder",
          rootIds: ["telegram--1001"],
          currentFolderId: "telegram--1001",
          sortField: "name",
          sortDir: "asc",
          filterLanguage: "en",
        },
      },
      deps,
    );
    let last = deps.posts[deps.posts.length - 1];
    if (last?.type !== "results") throw new Error("expected results");
    expect(last.hits.map((h) => h.id).sort()).toEqual(["-1001:1", "-1001:2"]);

    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 702,
        query: "song",
        limit: 10,
        userEmail: "telegram:42",
        context: {
          mode: "recursive",
          rootIds: ["telegram--1001"],
          currentFolderId: "telegram--1001",
          sortField: "name",
          sortDir: "asc",
          filterLanguage: "en",
        },
      },
      deps,
    );
    last = deps.posts[deps.posts.length - 1];
    if (last?.type !== "results") throw new Error("expected results");
    expect(last.hits.map((h) => h.id).sort()).toEqual(["-1001:1", "-1001:2"]);
  });

  it("M4. Drive resourceKey rides through the SearchHit for shared link-shared results", async () => {
    const deps = makeDeps({
      files: [
        {
          ...makeFile("shared-1", "Song shared.mp3", {
            parentId: "shared-root",
            userEmail: "me@x",
          }),
          resourceKey: "rk-shared",
        },
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 801,
        query: "song",
        limit: 10,
        userEmail: "me@x",
        context: {
          mode: "global",
          rootIds: ["shared-root"],
          sortField: "relevance",
          sortDir: "desc",
          filterLanguage: "en",
        },
      },
      deps,
    );
    const hit = hitsOf(deps.posts).find((h) => h.id === "shared-1");
    expect(hit?.resourceKey).toBe("rk-shared");
    expect(hit?.sourceKind).toBeUndefined();
  });

  it("M6. Telegram track dates flow into hits and sort mixed-source results by modifiedTime", async () => {
    const deps = makeDeps({
      files: [
        {
          ...makeFile("drive-old", "Song drive.mp3", {
            userEmail: "me@x",
          }),
          modifiedTime: "2024-01-01T00:00:00.000Z",
        },
      ],
      telegramRows: [
        makeTelegramRow("me@x", "-1001", 7, {
          title: "Song telegram new",
          modifiedTime: "2025-06-01T00:00:00.000Z",
        }),
        makeTelegramRow("me@x", "-1001", 8, {
          title: "Song telegram mid",
          modifiedTime: "2024-06-01T00:00:00.000Z",
        }),
      ],
    });
    const ctxBase = {
      mode: "global" as const,
      rootIds: ["root", "telegram--1001"],
      filterLanguage: "en" as const,
    };
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 911,
        query: "song",
        limit: 10,
        userEmail: "me@x",
        context: {
          ...ctxBase,
          sortField: "modifiedTime",
          sortDir: "asc",
        },
      },
      deps,
    );
    let hits = hitsOf(deps.posts);
    expect(hits.map((h) => h.id)).toEqual(["drive-old", "-1001:8", "-1001:7"]);
    expect(hits.find((h) => h.id === "-1001:7")?.modifiedTime).toBe(
      "2025-06-01T00:00:00.000Z",
    );

    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 912,
        query: "song",
        limit: 10,
        userEmail: "me@x",
        context: {
          ...ctxBase,
          sortField: "modifiedTime",
          sortDir: "desc",
        },
      },
      deps,
    );
    hits = hitsOf(deps.posts);
    expect(hits.map((h) => h.id)).toEqual(["-1001:7", "-1001:8", "drive-old"]);
  });

  it("M5. a Drive hit and a Telegram track sharing the raw id both index and come back", async () => {
    const deps = makeDeps({
      files: [
        makeFile("-1001:7", "Collision drive.mp3", { userEmail: "me@x" }),
      ],
      telegramRows: [
        makeTelegramRow("me@x", "-1001", 7, { title: "Collision telegram" }),
      ],
    });
    await handleSearchWorkerMessage(
      {
        type: "query",
        requestId: 901,
        query: "collision",
        limit: 10,
        userEmail: "me@x",
        context: {
          mode: "global",
          rootIds: ["root", "telegram--1001"],
          sortField: "name",
          sortDir: "asc",
          filterLanguage: "en",
        },
      },
      deps,
    );
    const hits = hitsOf(deps.posts);
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => h.id)).toEqual(["-1001:7", "-1001:7"]);
    expect(hits.some((h) => h.sourceKind === "telegram")).toBe(true);
    expect(hits.some((h) => h.sourceKind !== "telegram")).toBe(true);
  });
});
