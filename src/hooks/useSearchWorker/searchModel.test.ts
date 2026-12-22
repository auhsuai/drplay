import { describe, expect, it } from "vitest";
import { IDENTITY_SEPARATOR } from "./constants";
import {
  buildDispatchFrame,
  buildPostedRootIds,
  buildRootsKey,
  buildSearchIdentity,
  readTruncation,
  resolveExposedResult,
  resolveSearchStatus,
  resolveSearchTotalMatches,
  resolveSearchTruncated,
} from "./searchModel";
import type { StoredResult } from "./types";

const result: StoredResult = {
  identity: "id-a",
  epoch: 2,
  hits: [],
  totalMatches: 10,
  truncated: true,
};

describe("useSearchWorker searchModel", () => {
  it.each([
    [
      { totalMatches: 5, truncated: true },
      { totalMatches: 5, truncated: true },
    ],
    [
      { totalMatches: 5, truncated: false },
      { totalMatches: 5, truncated: false },
    ],
    [
      { totalMatches: -1, truncated: true },
      { totalMatches: undefined, truncated: false },
    ],
    [
      { totalMatches: 1.5, truncated: true },
      { totalMatches: undefined, truncated: false },
    ],
    [
      { totalMatches: Number.NaN, truncated: true },
      { totalMatches: undefined, truncated: false },
    ],
    [
      { totalMatches: "5", truncated: true },
      { totalMatches: undefined, truncated: false },
    ],
    [{ truncated: true }, { totalMatches: undefined, truncated: false }],
    [
      { totalMatches: 0, truncated: true },
      { totalMatches: 0, truncated: true },
    ],
  ])("validates truncation bookkeeping %o", (response, expected) => {
    expect(readTruncation(response)).toEqual(expected);
  });

  it("sorts root ids into an order-independent key", () => {
    expect(buildRootsKey(["b", "a"])).toBe(`a${IDENTITY_SEPARATOR}b`);
    expect(buildRootsKey(["a", "b"])).toBe(buildRootsKey(["b", "a"]));
    expect(buildRootsKey([])).toBe("");
  });

  it("builds an identity from all query/scope parts", () => {
    expect(
      buildSearchIdentity(
        "song",
        "me@x",
        "root",
        "global",
        "f1",
        "name",
        "asc",
        "vi",
        "meta",
      ),
    ).toBe(
      [
        "song",
        "me@x",
        "root",
        "global",
        "f1",
        "name",
        "asc",
        "vi",
        "meta",
      ].join(IDENTITY_SEPARATOR),
    );
    expect(
      buildSearchIdentity(
        "song",
        "me@x",
        "root",
        "global",
        undefined,
        "name",
        "asc",
      ),
    ).toContain(
      `global${IDENTITY_SEPARATOR}${IDENTITY_SEPARATOR}name${IDENTITY_SEPARATOR}asc${IDENTITY_SEPARATOR}en`,
    );
  });

  it("derives posted root ids from the content key", () => {
    expect(buildPostedRootIds("")).toEqual([]);
    expect(buildPostedRootIds(`a${IDENTITY_SEPARATOR}b`)).toEqual(["a", "b"]);
    expect(buildPostedRootIds(IDENTITY_SEPARATOR)).toEqual([]);
  });

  it("builds the dispatch frame and omits undefined currentFolderId", () => {
    expect(
      buildDispatchFrame(
        "q",
        50,
        "me@x",
        "global",
        undefined,
        "name",
        "asc",
        ["r1"],
        "vi",
        { r1: "Library" },
        { r1: "google" },
      ),
    ).toEqual({
      query: "q",
      limit: 50,
      userEmail: "me@x",
      context: {
        mode: "global",
        rootIds: ["r1"],
        sortField: "name",
        sortDir: "asc",
        filterLanguage: "vi",
        rootNames: { r1: "Library" },
        rootSources: { r1: "google" },
      },
    });
    expect(
      buildDispatchFrame(
        "q",
        50,
        "me@x",
        "recursive",
        "f1",
        "name",
        "asc",
        [],
        "en",
      ).context.currentFolderId,
    ).toBe("f1");
  });

  it("exposes results only for the matching identity and epoch", () => {
    expect(resolveExposedResult(result, "id-a", 2)).toBe(result);
    expect(resolveExposedResult(result, "id-b", 2)).toBeNull();
    expect(resolveExposedResult(result, "id-a", 3)).toBeNull();
    expect(resolveExposedResult(null, "id-a", 2)).toBeNull();
  });

  it.each([
    ["", null, "idle"],
    ["q", null, "pending"],
    [
      "q",
      { identity: "id-a", epoch: 2, status: "success" as const },
      "success",
    ],
    ["q", { identity: "id-a", epoch: 3, status: "error" as const }, "pending"],
    ["q", { identity: "id-b", epoch: 2, status: "error" as const }, "pending"],
  ])("resolves status for query %s", (query, settled, expected) => {
    expect(resolveSearchStatus(query, settled, "id-a", 2)).toBe(expected);
  });

  it("hides cap bookkeeping for empty queries and mismatched exposure", () => {
    expect(resolveSearchTotalMatches("q", result)).toBe(10);
    expect(resolveSearchTotalMatches("", result)).toBeUndefined();
    expect(resolveSearchTruncated("q", result)).toBe(true);
    expect(resolveSearchTruncated("", result)).toBe(false);
    expect(resolveSearchTotalMatches("q", null)).toBeUndefined();
    expect(resolveSearchTruncated("q", null)).toBe(false);
  });
});
