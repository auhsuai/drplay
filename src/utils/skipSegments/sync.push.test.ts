// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { DEFAULT_USER_EMAIL } from "../storageKeys";
import { updateAppConfig } from "../appConfigDoc";
import {
  SEGMENT_DOC_VERSION,
  SKIP_SEGMENTS_DOC_FIELD,
  TOMBSTONE_MAX_AGE_MS,
  pushSegments,
} from "./sync";
import type { SegmentDoc } from "./sync";
import {
  DAY_MS,
  EMAIL,
  row,
  segment,
  setUser,
  type CapturedError,
} from "./sync.testUtils";

// The Drive pair is mocked at the seam this module actually owns: the merge
// decisions. `updateAppConfig` is mocked for push tests (it is tested on its
// own in appConfigDoc.test.ts) so the callback can be driven with an exact
// remote document; `getAppConfig` is mocked for pull tests.
vi.mock("../driveApi", () => ({ getAppConfig: vi.fn() }));
vi.mock("../appConfigDoc", () => ({ updateAppConfig: vi.fn() }));

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
    async () => {},
  ),
}));

vi.mock("../errorLog", () => ({ captureError: captureErrorMock }));

const mockedUpdateAppConfig = vi.mocked(updateAppConfig);

// Documents actually produced by the push callback, captured as it runs — the
// callback needs the REAL remote document (it decides what to prune from it),
// so replaying it later with an empty one would change its behaviour.
let producedDocs: Record<string, unknown>[] = [];

/** Make updateAppConfig drive its callback with `remote` and apply the result. */
function withRemoteDoc(remote: Record<string, unknown>): void {
  mockedUpdateAppConfig.mockImplementation((_token, mutate) => {
    const doc = mutate({ ...remote });
    producedDocs.push(doc);
    return Promise.resolve({ ok: true, doc });
  });
}

/** The segment document the push callback produced on the last call. */
function pushedDocAt(index = 0): SegmentDoc | undefined {
  return producedDocs[index]?.[SKIP_SEGMENTS_DOC_FIELD] as
    SegmentDoc | undefined;
}

beforeEach(async () => {
  captureErrorMock.mockClear();
  mockedUpdateAppConfig.mockReset();
  producedDocs = [];
  await db.skipSegments.clear();
  setUser(EMAIL);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.skipSegments.clear();
  setUser(null);
});

describe("pushSegments", () => {
  it("writes the local rows (tombstones included) into the skipSegments field", async () => {
    await db.skipSegments.bulkPut([
      row({ id: "live" }),
      row({ id: "gone", deleted: true, enabled: false }),
    ]);
    withRemoteDoc({ updatedAt: 1, rootFolderId: "keep-me" });

    await expect(pushSegments("tok")).resolves.toBe(true);

    const doc = pushedDocAt();
    expect(doc?.v).toBe(SEGMENT_DOC_VERSION);
    expect(doc?.segments.map((s) => s.id).sort()).toEqual(["gone", "live"]);
    // The other feature's key must survive the write.
    const call = mockedUpdateAppConfig.mock.calls[0];
    expect(call?.[1]({ rootFolderId: "keep-me" })).toMatchObject({
      rootFolderId: "keep-me",
    });
  });

  it("KEEPS a local tombstone the remote document has never seen", async () => {
    // The core anti-resurrection rule: pruning before the remote has the
    // tombstone would let the other device's copy come back on the next pull.
    const oldTomb = row({
      id: "old-tomb",
      deleted: true,
      enabled: false,
      updatedAt: Date.now() - TOMBSTONE_MAX_AGE_MS - DAY_MS,
    });
    await db.skipSegments.bulkPut([oldTomb]);
    withRemoteDoc({ updatedAt: 1 }); // remote holds no segment at all

    await pushSegments("tok");

    expect(pushedDocAt()?.segments.map((s) => s.id)).toEqual(["old-tomb"]);
  });

  it("prunes a tombstone the remote document already carries and that is old enough", async () => {
    const now = Date.now();
    const oldTomb = row({
      id: "old-tomb",
      deleted: true,
      enabled: false,
      updatedAt: now - TOMBSTONE_MAX_AGE_MS - DAY_MS,
    });
    const freshTomb = row({
      id: "fresh-tomb",
      deleted: true,
      enabled: false,
      updatedAt: now,
    });
    const live = row({ id: "live" });
    await db.skipSegments.bulkPut([oldTomb, freshTomb, live]);

    const remoteDoc: SegmentDoc = {
      v: SEGMENT_DOC_VERSION,
      updatedAt: 1,
      segments: [oldTomb, freshTomb].map((r) => ({
        id: r.id,
        scope: { kind: "file", trackId: "track-1" },
        start: r.start,
        end: r.end,
        category: "intro",
        enabled: r.enabled,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        deleted: true,
      })),
    };
    withRemoteDoc({ [SKIP_SEGMENTS_DOC_FIELD]: remoteDoc });

    await pushSegments("tok");

    expect(
      pushedDocAt()
        ?.segments.map((s) => s.id)
        .sort(),
    ).toEqual(["fresh-tomb", "live"]);
  });

  it("does NOT wipe a row another device added since our last pull", async () => {
    // The push publishes the local rows, but the remote may already hold rows
    // this device has not pulled yet. Replacing the list wholesale would be the
    // whole-document clobbering bug one level down.
    await db.skipSegments.bulkPut([row({ id: "mine", updatedAt: 1_000 })]);
    const remoteRow = segment({
      id: "theirs",
      updatedAt: 2_000,
      scope: { kind: "folder", folderId: "F1" },
    });
    withRemoteDoc({
      [SKIP_SEGMENTS_DOC_FIELD]: {
        v: SEGMENT_DOC_VERSION,
        updatedAt: 2_000,
        segments: [remoteRow],
      },
    });

    await pushSegments("tok");

    expect(
      pushedDocAt()
        ?.segments.map((s) => s.id)
        .sort(),
    ).toEqual(["mine", "theirs"]);
  });

  it("keeps the NEWER revision when the remote holds it", async () => {
    await db.skipSegments.bulkPut([
      row({ id: "both", updatedAt: 1_000, end: 10 }),
    ]);
    withRemoteDoc({
      [SKIP_SEGMENTS_DOC_FIELD]: {
        v: SEGMENT_DOC_VERSION,
        updatedAt: 2_000,
        segments: [segment({ id: "both", updatedAt: 2_000, end: 40 })],
      },
    });

    await pushSegments("tok");

    const pushed = pushedDocAt()?.segments;
    expect(pushed).toHaveLength(1);
    expect(pushed?.[0]?.end).toBe(40);
  });

  it("returns false and logs when the update did not land", async () => {
    await db.skipSegments.bulkPut([row()]);
    mockedUpdateAppConfig.mockResolvedValue({ ok: false, reason: "network" });

    await expect(pushSegments("tok")).resolves.toBe(false);

    const logged = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(logged.some((m) => m.includes("push-failed: network"))).toBe(true);
    expect(logged.every((m) => !m.includes("seg-1"))).toBe(true);
  });

  it("refuses to push while the account is still the sentinel", async () => {
    setUser(null);
    await db.skipSegments.bulkPut([row({ userEmail: DEFAULT_USER_EMAIL })]);

    await expect(pushSegments("tok")).resolves.toBe(false);

    expect(mockedUpdateAppConfig).not.toHaveBeenCalled();
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: "skipSegments/sync" }),
    );
  });

  it("refuses to push an EMPTY document while local rows exist (degraded read)", async () => {
    // A broken IndexedDB read degrades to [] by design elsewhere; publishing
    // that would erase every segment on the other device. The row count is the
    // cross-check that catches it.
    await db.skipSegments.bulkPut([
      row({ id: "unreadable-1" }),
      row({ id: "x" }),
    ]);
    const listSpy = vi
      .spyOn(await import("./repository"), "listAllSegmentsForSync")
      .mockResolvedValue([]);

    await expect(pushSegments("tok")).resolves.toBe(false);

    expect(mockedUpdateAppConfig).not.toHaveBeenCalled();
    const logged = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      logged.some((m) => m.includes("push-skipped-local-read-degraded")),
    ).toBe(true);
    listSpy.mockRestore();
  });
});
