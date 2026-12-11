import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { captureError } from "../utils/errorLog";
import {
  FULL_SYNC_CHECKPOINT_VERSION,
  FULL_SYNC_META_KEY,
  MAX_PERSISTED_UNCLASSIFIABLE_IDS,
  appendUnclassifiableIds,
  clearFullSyncCheckpoint,
  createPassId,
  fullSyncChainKey,
  newChainCheckpoint,
  readChainCheckpoints,
  readCheckpointMeta,
  writeChainCheckpoint,
  writeCheckpointMeta,
  type FullSyncCheckpointMeta,
} from "./fullSyncCheckpoint";

// The checkpoint module only logs through logWorkerError, which resolves to
// captureError in the main log table. Mocking the sink keeps this suite off the
// errorLogs table (no async write racing the afterEach cleanup) and lets a test
// assert what was logged without reading the DB.
vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(),
  sanitizeString: (value: string) => value,
}));

const mockedCaptureError = vi.mocked(captureError);

const OWNER = "owner@example.com";
const OTHER_OWNER = "other@example.com";
const START_TOKEN = "drive-start-page-token-1";
// Mirrors syncState.START_PAGE_TOKEN_KEY: the checkpoint sweep must never touch
// the delta-sync cursor, so the literal is pinned here on purpose.
const DELTA_START_PAGE_TOKEN_KEY = "startPageToken";

const PASS_ID = createPassId();

function makeMeta(
  overrides: Partial<FullSyncCheckpointMeta> = {},
): FullSyncCheckpointMeta {
  return {
    version: FULL_SYNC_CHECKPOINT_VERSION,
    passId: PASS_ID,
    ownerEmail: OWNER,
    startToken: START_TOKEN,
    ...overrides,
  };
}

async function storedChainKeys(): Promise<string[]> {
  const keys = await db.syncState.toCollection().primaryKeys();
  return keys.filter((key) => key.startsWith("fullSyncChain:")).sort();
}

beforeEach(async () => {
  mockedCaptureError.mockClear();
  await db.syncState.clear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.syncState.clear();
});

describe("fullSyncChainKey", () => {
  it("namespaces chain state under the syncState key prefix", () => {
    expect(fullSyncChainKey("folders")).toBe("fullSyncChain:folders");
    expect(fullSyncChainKey("audio")).toBe("fullSyncChain:audio");
    expect(fullSyncChainKey("video")).toBe("fullSyncChain:video");
  });
});

describe("createPassId / newChainCheckpoint", () => {
  it("creates a distinct pass id on every call within the same millisecond", () => {
    const ids = new Set(Array.from({ length: 100 }, () => createPassId()));
    expect(ids.size).toBe(100);
    for (const id of ids) expect(id.length).toBeGreaterThan(0);
  });

  it("starts a chain at the beginning of its listing with zero counters", () => {
    expect(newChainCheckpoint("pass-1")).toEqual({
      version: FULL_SYNC_CHECKPOINT_VERSION,
      passId: "pass-1",
      pageToken: "",
      pagesWritten: 0,
      filesWritten: 0,
      unclassifiableIds: [],
      idsTruncated: false,
    });
  });
});

describe("checkpoint persistence", () => {
  it("round-trips the meta record through syncState", async () => {
    const meta = makeMeta();
    await writeCheckpointMeta(meta);

    expect(await readCheckpointMeta(OWNER)).toEqual(meta);
    expect(await db.syncState.get(FULL_SYNC_META_KEY)).toEqual({
      key: FULL_SYNC_META_KEY,
      value: meta,
    });
  });

  it("round-trips chain state and returns only the requested pass id", async () => {
    const folders = {
      ...newChainCheckpoint(PASS_ID),
      pageToken: "page-2",
      pagesWritten: 2,
      filesWritten: 1234,
      unclassifiableIds: ["missing-1", "missing-2"],
    };
    const audio = { ...newChainCheckpoint(PASS_ID), pageToken: "page-9" };
    const stale = { ...newChainCheckpoint("an-older-pass"), pageToken: "old" };
    await writeChainCheckpoint("folders", folders);
    await writeChainCheckpoint("audio", audio);
    await db.syncState.put({
      key: fullSyncChainKey("video"),
      value: stale,
    });

    const states = await readChainCheckpoints(PASS_ID, [
      "folders",
      "audio",
      "video",
    ]);

    expect(states.size).toBe(2);
    expect(states.get("folders")).toEqual(folders);
    expect(states.get("audio")).toEqual(audio);
    expect(states.has("video")).toBe(false);
  });

  it("treats chains that were never written as absent", async () => {
    const states = await readChainCheckpoints(PASS_ID, ["folders", "video"]);
    expect(states.size).toBe(0);
    expect(states.get("folders")).toBeUndefined();
    // No chains to read is not an error — just an empty map.
    expect((await readChainCheckpoints(PASS_ID, [])).size).toBe(0);
  });

  it("treats a missing meta record as no checkpoint", async () => {
    expect(await readCheckpointMeta(OWNER)).toBeNull();
  });
});

describe("checkpoint validation (Dexie values are unknown)", () => {
  const corruptMetaValues: readonly unknown[] = [
    "not-a-checkpoint",
    42,
    null,
    [],
    // version missing
    { passId: PASS_ID, ownerEmail: OWNER, startToken: START_TOKEN },
    // version from a future/unknown schema
    {
      version: 2,
      passId: PASS_ID,
      ownerEmail: OWNER,
      startToken: START_TOKEN,
    },
    // passId missing
    { version: 1, ownerEmail: OWNER, startToken: START_TOKEN },
    // ownerEmail wrong type
    { version: 1, passId: PASS_ID, ownerEmail: 7, startToken: START_TOKEN },
    // startToken wrong type
    { version: 1, passId: PASS_ID, ownerEmail: OWNER, startToken: 7 },
  ];

  it("returns null for every corrupt or unknown-version meta value", async () => {
    for (const value of corruptMetaValues) {
      await db.syncState.put({ key: FULL_SYNC_META_KEY, value });
      expect(await readCheckpointMeta(OWNER), JSON.stringify(value)).toBeNull();
    }
  });

  it("returns null instead of throwing on corrupt chain records", async () => {
    const good = newChainCheckpoint(PASS_ID);
    const corruptChainValues: readonly unknown[] = [
      "garbage",
      null,
      { ...good, version: 2 },
      { ...good, pageToken: 12 },
      { ...good, pagesWritten: -1 },
      { ...good, filesWritten: 1.5 },
      { ...good, idsTruncated: "yes" },
      { ...good, passId: undefined },
    ];
    for (const value of corruptChainValues) {
      await db.syncState.put({ key: fullSyncChainKey("audio"), value });
      const states = await readChainCheckpoints(PASS_ID, ["audio"]);
      expect(states.size, JSON.stringify(value)).toBe(0);
    }
  });

  it("keeps only non-empty string ids when reading a chain back", async () => {
    const state = {
      ...newChainCheckpoint(PASS_ID),
      unclassifiableIds: ["keep-1", 7, "", "keep-2", null],
    };
    await db.syncState.put({ key: fullSyncChainKey("audio"), value: state });

    const states = await readChainCheckpoints(PASS_ID, ["audio"]);
    expect(states.get("audio")?.unclassifiableIds).toEqual([
      "keep-1",
      "keep-2",
    ]);
  });
});

describe("checkpoint owner scoping", () => {
  it("discards another account's checkpoint (meta + every chain key)", async () => {
    await writeCheckpointMeta(makeMeta({ ownerEmail: OTHER_OWNER }));
    await writeChainCheckpoint("folders", {
      ...newChainCheckpoint(PASS_ID),
      pageToken: "page-2",
    });
    await writeChainCheckpoint("video", newChainCheckpoint(PASS_ID));

    expect(await readCheckpointMeta(OWNER)).toBeNull();

    expect(await db.syncState.get(FULL_SYNC_META_KEY)).toBeUndefined();
    expect(await storedChainKeys()).toEqual([]);
  });
});

describe("read failures", () => {
  it("returns an empty map and logs a warn when the chain read fails", async () => {
    vi.spyOn(db.syncState, "bulkGet").mockRejectedValue(
      new Error("IndexedDB read failed"),
    );

    const states = await readChainCheckpoints(PASS_ID, ["folders", "audio"]);

    expect(states.size).toBe(0);
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    const logged = mockedCaptureError.mock.calls[0]?.[0];
    expect(logged?.level).toBe("warn");
    expect(logged?.source).toBe("proSync/full-sync-checkpoint");
    // Never log the pass id or the Drive page token — only the phase/kind.
    expect(logged?.message).not.toContain(PASS_ID);
    expect(logged?.message).not.toContain("pageToken");
  });

  it("returns null and logs a warn when the meta read fails", async () => {
    vi.spyOn(db.syncState, "get").mockRejectedValue(
      new Error("IndexedDB read failed"),
    );

    expect(await readCheckpointMeta(OWNER)).toBeNull();
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    const logged = mockedCaptureError.mock.calls[0]?.[0];
    expect(logged?.level).toBe("warn");
    expect(logged?.source).toBe("proSync/full-sync-checkpoint");
    expect(logged?.message).not.toContain(OWNER);
  });

  it("propagates write failures so the caller decides how to report them", async () => {
    vi.spyOn(db.syncState, "put").mockRejectedValue(
      new Error("IndexedDB write failed"),
    );

    await expect(writeCheckpointMeta(makeMeta())).rejects.toThrow(
      "IndexedDB write failed",
    );
    await expect(
      writeChainCheckpoint("folders", newChainCheckpoint(PASS_ID)),
    ).rejects.toThrow("IndexedDB write failed");
  });
});

describe("appendUnclassifiableIds", () => {
  it("appends in order while dropping duplicates, blanks and already-known ids", () => {
    const start = {
      ...newChainCheckpoint(PASS_ID),
      unclassifiableIds: ["seen"],
    };

    const next = appendUnclassifiableIds(start, [
      "b",
      "a",
      "b",
      "",
      "seen",
      "c",
      "a",
    ]);

    expect(next.unclassifiableIds).toEqual(["seen", "b", "a", "c"]);
    expect(next.idsTruncated).toBe(false);
    // Pure: the input state is untouched.
    expect(start.unclassifiableIds).toEqual(["seen"]);
  });

  it("returns a new state object even when nothing new was appended", () => {
    const start = newChainCheckpoint(PASS_ID);
    const next = appendUnclassifiableIds(start, []);
    expect(next).not.toBe(start);
    expect(next).toEqual(start);
  });

  it("caps the persisted ids at MAX and records the truncation", () => {
    expect(MAX_PERSISTED_UNCLASSIFIABLE_IDS).toBe(2000);
    const ids = Array.from(
      { length: MAX_PERSISTED_UNCLASSIFIABLE_IDS + 1 },
      (_, index) => `id-${index.toString()}`,
    );

    const next = appendUnclassifiableIds(newChainCheckpoint(PASS_ID), ids);

    expect(next.unclassifiableIds.length).toBe(
      MAX_PERSISTED_UNCLASSIFIABLE_IDS,
    );
    expect(next.unclassifiableIds[0]).toBe("id-0");
    expect(next.unclassifiableIds[MAX_PERSISTED_UNCLASSIFIABLE_IDS - 1]).toBe(
      `id-${(MAX_PERSISTED_UNCLASSIFIABLE_IDS - 1).toString()}`,
    );
    expect(next.idsTruncated).toBe(true);
  });

  it("stays truncated once the cap was hit, even for an accepted id", () => {
    const full = {
      ...newChainCheckpoint(PASS_ID),
      unclassifiableIds: Array.from(
        { length: MAX_PERSISTED_UNCLASSIFIABLE_IDS },
        (_, index) => `id-${index.toString()}`,
      ),
      idsTruncated: true,
    };

    const next = appendUnclassifiableIds(full, ["one-more"]);

    expect(next.idsTruncated).toBe(true);
    expect(next.unclassifiableIds.length).toBe(
      MAX_PERSISTED_UNCLASSIFIABLE_IDS,
    );
  });

  it("does not mutate the pass id/version/counters it was given", () => {
    const start = {
      ...newChainCheckpoint(PASS_ID),
      pageToken: "page-3",
      pagesWritten: 3,
      filesWritten: 42,
    };

    const next = appendUnclassifiableIds(start, ["x"]);

    expect(next.version).toBe(start.version);
    expect(next.passId).toBe(start.passId);
    expect(next.pageToken).toBe("page-3");
    expect(next.pagesWritten).toBe(3);
    expect(next.filesWritten).toBe(42);
  });
});

describe("clearFullSyncCheckpoint", () => {
  it("clears the meta and every chain key but leaves the delta cursor alone", async () => {
    await writeCheckpointMeta(makeMeta());
    await writeChainCheckpoint("folders", newChainCheckpoint(PASS_ID));
    await writeChainCheckpoint("audio", newChainCheckpoint(PASS_ID));
    await db.syncState.put({
      key: DELTA_START_PAGE_TOKEN_KEY,
      value: "delta-cursor",
    });

    await clearFullSyncCheckpoint();

    expect(await db.syncState.get(FULL_SYNC_META_KEY)).toBeUndefined();
    expect(await storedChainKeys()).toEqual([]);
    expect(await db.syncState.get(DELTA_START_PAGE_TOKEN_KEY)).toEqual({
      key: DELTA_START_PAGE_TOKEN_KEY,
      value: "delta-cursor",
    });
  });

  it("is best-effort: a failing delete logs a warn and never throws", async () => {
    vi.spyOn(db.syncState, "toCollection").mockImplementation(() => {
      throw new Error("database is closed");
    });

    await expect(clearFullSyncCheckpoint()).resolves.toBeUndefined();
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    const logged = mockedCaptureError.mock.calls[0]?.[0];
    expect(logged?.level).toBe("warn");
    expect(logged?.source).toBe("proSync/full-sync-checkpoint");
  });
});
