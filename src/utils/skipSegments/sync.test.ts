// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import type { SkipSegmentRow } from "../../db/db";
import { DEFAULT_USER_EMAIL, USER_EMAIL_KEY } from "../storageKeys";
import { getAppConfig } from "../driveApi";
import { updateAppConfig } from "../appConfigDoc";
import { SKIP_SEGMENTS_CHANGED_EVENT } from "./repository";
import {
  SEGMENT_DOC_VERSION,
  SKIP_SEGMENTS_DOC_FIELD,
  TOMBSTONE_MAX_AGE_MS,
  buildSegmentDoc,
  mergeSegmentDocs,
  parseSegmentDocField,
  pruneTombstones,
  pullSegments,
  pushSegments,
} from "./sync";
import type { SegmentDoc } from "./sync";
import type { SkipSegment } from "./types";

// The Drive pair is mocked at the seam this module actually owns: the merge
// decisions. `updateAppConfig` is mocked for push tests (it is tested on its
// own in appConfigDoc.test.ts) so the callback can be driven with an exact
// remote document; `getAppConfig` is mocked for pull tests.
vi.mock("../driveApi", () => ({ getAppConfig: vi.fn() }));
vi.mock("../appConfigDoc", () => ({ updateAppConfig: vi.fn() }));

interface CapturedError {
  level?: string;
  source: string;
  message: string;
}

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
    async () => {},
  ),
}));

vi.mock("../errorLog", () => ({ captureError: captureErrorMock }));

const mockedGetAppConfig = vi.mocked(getAppConfig);
const mockedUpdateAppConfig = vi.mocked(updateAppConfig);

const EMAIL = "sync@example.com";
const DAY_MS = 24 * 60 * 60 * 1000;

function segment(overrides: Partial<SkipSegment> = {}): SkipSegment {
  return {
    id: "seg-1",
    scope: { kind: "file", trackId: "track-1" },
    start: 0,
    end: 10,
    category: "intro",
    enabled: true,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function row(overrides: Partial<SkipSegmentRow> = {}): SkipSegmentRow {
  return {
    id: "seg-1",
    userEmail: EMAIL,
    scopeKind: "file",
    trackId: "track-1",
    folderId: undefined,
    start: 0,
    end: 10,
    category: "intro",
    label: undefined,
    enabled: true,
    createdAt: 1_000,
    updatedAt: 1_000,
    deleted: undefined,
    ...overrides,
  };
}

function setUser(email: string | null): void {
  if (email === null) localStorage.removeItem(USER_EMAIL_KEY);
  else localStorage.setItem(USER_EMAIL_KEY, email);
}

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
  mockedGetAppConfig.mockReset();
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

// ─── buildSegmentDoc ────────────────────────────────────────────────────────

describe("buildSegmentDoc", () => {
  it("carries the version, the caller's clock and every row — tombstones included", () => {
    const rows = [
      segment({ id: "live" }),
      segment({ id: "gone", deleted: true, enabled: false }),
    ];

    const doc = buildSegmentDoc(rows, 4_242);

    expect(doc).toEqual({
      v: SEGMENT_DOC_VERSION,
      updatedAt: 4_242,
      segments: rows,
    });
  });

  it("deep-copies rows so the document cannot alias a live store object", () => {
    const live = segment({ id: "live" });

    const doc = buildSegmentDoc([live], 1);
    live.start = 999;
    if (live.scope.kind === "file") live.scope.trackId = "mutated";

    expect(doc.segments[0]).toEqual({
      ...segment({ id: "live" }),
      scope: { kind: "file", trackId: "track-1" },
    });
  });
});

// ─── mergeSegmentDocs ───────────────────────────────────────────────────────

describe("mergeSegmentDocs - last-writer-wins per row id", () => {
  it("local-only row → pushed remotely", () => {
    const local = [segment({ id: "only-local" })];

    const { toWriteLocally, toPushRemotely } = mergeSegmentDocs(local, []);

    expect(toPushRemotely.map((s) => s.id)).toEqual(["only-local"]);
    expect(toWriteLocally).toEqual([]);
  });

  it("remote-only row → written locally", () => {
    const remote = [segment({ id: "only-remote" })];

    const { toWriteLocally, toPushRemotely } = mergeSegmentDocs([], remote);

    expect(toWriteLocally.map((s) => s.id)).toEqual(["only-remote"]);
    expect(toPushRemotely).toEqual([]);
  });

  it("both present, local newer → local wins (pushed, not overwritten)", () => {
    const local = [segment({ id: "both", updatedAt: 2_000, end: 20 })];
    const remote = [segment({ id: "both", updatedAt: 1_000, end: 10 })];

    const { toWriteLocally, toPushRemotely } = mergeSegmentDocs(local, remote);

    expect(toPushRemotely).toEqual(local);
    expect(toWriteLocally).toEqual([]);
  });

  it("both present, remote newer → remote wins (adopted locally)", () => {
    const local = [segment({ id: "both", updatedAt: 1_000, end: 10 })];
    const remote = [segment({ id: "both", updatedAt: 2_000, end: 20 })];

    const { toWriteLocally, toPushRemotely } = mergeSegmentDocs(local, remote);

    expect(toWriteLocally).toEqual(remote);
    expect(toPushRemotely).toEqual([]);
  });

  it("equal timestamps and identical content → no write in either direction", () => {
    const local = [segment({ id: "same", updatedAt: 5_000 })];
    const remote = [segment({ id: "same", updatedAt: 5_000 })];

    const result = mergeSegmentDocs(local, remote);

    expect(result.toWriteLocally).toEqual([]);
    expect(result.toPushRemotely).toEqual([]);
  });

  it("equal timestamps but DIFFERENT content resolves to remote", () => {
    const local = [segment({ id: "tie", updatedAt: 5_000, end: 10 })];
    const remote = [segment({ id: "tie", updatedAt: 5_000, end: 30 })];

    const { toWriteLocally, toPushRemotely } = mergeSegmentDocs(local, remote);

    expect(toWriteLocally).toEqual([remote[0]]);
    expect(toPushRemotely).toEqual([]);
  });

  it("a NEWER local tombstone propagates the delete", () => {
    const local = [
      segment({ id: "gone", deleted: true, enabled: false, updatedAt: 3_000 }),
    ];
    const remote = [segment({ id: "gone", updatedAt: 2_000 })];

    const { toPushRemotely } = mergeSegmentDocs(local, remote);

    expect(toPushRemotely).toEqual(local);
  });

  it("a NEWER remote tombstone deletes the local row", () => {
    const local = [segment({ id: "gone", updatedAt: 2_000 })];
    const remote = [
      segment({ id: "gone", deleted: true, enabled: false, updatedAt: 3_000 }),
    ];

    const { toWriteLocally } = mergeSegmentDocs(local, remote);

    expect(toWriteLocally).toEqual(remote);
  });

  it("a STALE remote tombstone cannot resurrect or delete a newer local edit", () => {
    // The local row was re-edited after the other device deleted it: the newer
    // edit wins, so the segment stays alive and is pushed back.
    const local = [segment({ id: "back", updatedAt: 9_000 })];
    const remote = [
      segment({ id: "back", deleted: true, enabled: false, updatedAt: 1_000 }),
    ];

    const { toWriteLocally, toPushRemotely } = mergeSegmentDocs(local, remote);

    expect(toPushRemotely).toEqual(local);
    expect(toWriteLocally).toEqual([]);
  });

  it("handles disjoint id sets in one pass", () => {
    const local = [
      segment({ id: "a" }),
      segment({ id: "shared", updatedAt: 2 }),
    ];
    const remote = [
      segment({ id: "b" }),
      segment({ id: "shared", updatedAt: 1 }),
    ];

    const { toWriteLocally, toPushRemotely } = mergeSegmentDocs(local, remote);

    expect(toPushRemotely.map((s) => s.id)).toEqual(["a", "shared"]);
    expect(toWriteLocally.map((s) => s.id)).toEqual(["b"]);
  });
});

// ─── pruneTombstones ────────────────────────────────────────────────────────

describe("pruneTombstones", () => {
  const now = 100 * DAY_MS;

  it("keeps live rows forever, however old they are", () => {
    const ancient = segment({ id: "live", updatedAt: 0 });

    expect(pruneTombstones([ancient], now, TOMBSTONE_MAX_AGE_MS)).toEqual([
      ancient,
    ]);
  });

  it("keeps a tombstone younger than the max age", () => {
    const fresh = segment({ deleted: true, updatedAt: now - DAY_MS });

    expect(pruneTombstones([fresh], now, TOMBSTONE_MAX_AGE_MS)).toEqual([
      fresh,
    ]);
  });

  it("drops a tombstone older than the max age", () => {
    const stale = segment({
      deleted: true,
      updatedAt: now - TOMBSTONE_MAX_AGE_MS - 1,
    });

    expect(pruneTombstones([stale], now, TOMBSTONE_MAX_AGE_MS)).toEqual([]);
  });

  it("keeps a tombstone stamped in the future (clock skew must not expire it)", () => {
    const future = segment({ deleted: true, updatedAt: now + DAY_MS });

    expect(pruneTombstones([future], now, TOMBSTONE_MAX_AGE_MS)).toEqual([
      future,
    ]);
  });

  it("is exactly 30 days and is a named constant", () => {
    expect(TOMBSTONE_MAX_AGE_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });
});

// ─── parseSegmentDocField ───────────────────────────────────────────────────

describe("parseSegmentDocField", () => {
  it("returns [] for an absent field (config from before this feature)", () => {
    expect(parseSegmentDocField(undefined)).toEqual([]);
  });

  it("returns [] + warns for an unsupported/missing version", () => {
    const warn = vi.fn();

    expect(
      parseSegmentDocField({ v: 99, segments: [segment()] }, warn),
    ).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("remote-doc-version-unsupported"),
    );
  });

  it("returns [] + warns when segments is not an array", () => {
    const warn = vi.fn();

    expect(parseSegmentDocField({ v: 1, segments: {} }, warn)).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it("drops bad rows with ONE aggregated warn carrying a count only", () => {
    const warn = vi.fn();
    const good = segment({ id: "good" });

    const parsed = parseSegmentDocField(
      {
        v: SEGMENT_DOC_VERSION,
        segments: [
          good,
          { ...segment({ id: "bad-cat" }), category: "explosion" },
          { ...segment({ id: "bad-range" }), end: -1 },
          { ...segment({ id: "bad-scope" }), scope: { kind: "file" } },
          "nonsense",
        ],
      },
      warn,
    );

    expect(parsed.map((s) => s.id)).toEqual(["good"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("count=4"));
    // The warn must not smuggle row content (ids/titles) into the error log.
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain("bad-cat");
  });

  it("round-trips a folder-scoped tombstone with every field intact", () => {
    const original = segment({
      id: "folder-tomb",
      scope: { kind: "folder", folderId: "F1" },
      deleted: true,
      enabled: false,
      label: "Sponsor read",
    });

    const [parsed] = parseSegmentDocField({
      v: SEGMENT_DOC_VERSION,
      segments: [original],
    });

    expect(parsed).toEqual(original);
  });
});

// ─── pushSegments ───────────────────────────────────────────────────────────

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

// ─── pullSegments ───────────────────────────────────────────────────────────

describe("pullSegments", () => {
  const remoteDoc = (segments: SkipSegment[]): Record<string, unknown> => ({
    updatedAt: 7,
    [SKIP_SEGMENTS_DOC_FIELD]: {
      v: SEGMENT_DOC_VERSION,
      updatedAt: 7,
      segments,
    },
  });

  it("writes remote-only rows locally, mapped to the indexed row shape", async () => {
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([
        segment({
          id: "from-remote",
          scope: { kind: "folder", folderId: "F9" },
        }),
      ]),
    });

    await expect(pullSegments("tok")).resolves.toBe(true);

    const stored = await db.skipSegments.get("from-remote");
    expect(stored).toMatchObject({
      id: "from-remote",
      userEmail: EMAIL,
      scopeKind: "folder",
      folderId: "F9",
      trackId: undefined,
      category: "intro",
    });
  });

  it("does NOT overwrite a local row that is newer than the remote copy", async () => {
    await db.skipSegments.bulkPut([row({ id: "both", updatedAt: 9_000 })]);
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([segment({ id: "both", updatedAt: 1_000, end: 30 })]),
    });

    await pullSegments("tok");

    expect(await db.skipSegments.get("both")).toMatchObject({
      end: 10,
      updatedAt: 9_000,
    });
  });

  it("applies a remote tombstone so the delete reaches this device", async () => {
    await db.skipSegments.bulkPut([row({ id: "gone", updatedAt: 1_000 })]);
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([
        segment({
          id: "gone",
          deleted: true,
          enabled: false,
          updatedAt: 2_000,
        }),
      ]),
    });

    await pullSegments("tok");

    expect(await db.skipSegments.get("gone")).toMatchObject({
      deleted: true,
      enabled: false,
    });
  });

  it("dispatches the changed event so the UI repaints", async () => {
    const listener = vi.fn();
    window.addEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([segment({ id: "new" })]),
    });

    await pullSegments("tok");

    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);
  });

  it("does NOT dispatch the event when nothing needed writing", async () => {
    await db.skipSegments.bulkPut([row({ id: "same", updatedAt: 5_000 })]);
    const listener = vi.fn();
    window.addEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: remoteDoc([segment({ id: "same", updatedAt: 5_000 })]),
    });

    await pullSegments("tok");

    expect(listener).not.toHaveBeenCalled();
    window.removeEventListener(SKIP_SEGMENTS_CHANGED_EVENT, listener);
  });

  it("is a no-op for a confirmed missing config (first run)", async () => {
    mockedGetAppConfig.mockResolvedValue({ status: "missing" });

    await expect(pullSegments("tok")).resolves.toBe(true);
    expect(await db.skipSegments.count()).toBe(0);
  });

  it("writes nothing when the read failed (unknown remote state)", async () => {
    mockedGetAppConfig.mockResolvedValue({
      status: "failed",
      reason: "network",
    });

    await expect(pullSegments("tok")).resolves.toBe(false);

    expect(await db.skipSegments.count()).toBe(0);
    const logged = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(logged.some((m) => m.includes("pull-read-failed: network"))).toBe(
      true,
    );
  });

  it("treats an unsupported remote version as empty data, with a warn", async () => {
    mockedGetAppConfig.mockResolvedValue({
      status: "found",
      config: { [SKIP_SEGMENTS_DOC_FIELD]: { v: 99, segments: [segment()] } },
    });

    await expect(pullSegments("tok")).resolves.toBe(true);

    expect(await db.skipSegments.count()).toBe(0);
    const logged = captureErrorMock.mock.calls.map((call) => call[0].message);
    expect(
      logged.some((m) => m.includes("remote-doc-version-unsupported")),
    ).toBe(true);
  });

  it("never throws when the read itself throws", async () => {
    mockedGetAppConfig.mockRejectedValue(new Error("boom"));

    await expect(pullSegments("tok")).resolves.toBe(false);
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "skipSegments/sync",
        message: expect.stringContaining("pull-crashed") as unknown as string,
      }),
    );
  });
});
