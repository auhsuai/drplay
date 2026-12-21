// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import {
  SEGMENT_DOC_VERSION,
  TOMBSTONE_MAX_AGE_MS,
  buildSegmentDoc,
  mergeSegmentDocs,
  parseSegmentDocField,
  pruneTombstones,
} from "./sync";
import { DAY_MS, segment } from "./sync.testUtils";

// The Drive pair is mocked at the seam this module actually owns: the merge
// decisions. `updateAppConfig` is mocked for push tests (it is tested on its
// own in appConfigDoc.test.ts) so the callback can be driven with an exact
// remote document; `getAppConfig` is mocked for pull tests.
vi.mock("../driveApi", () => ({ getAppConfig: vi.fn() }));
vi.mock("../appConfigDoc", () => ({ updateAppConfig: vi.fn() }));
vi.mock("../errorLog", () => ({ captureError: vi.fn() }));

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
