import { describe, expect, it } from "vitest";
import {
  DOC_KINDS,
  historyDocKind,
  resolveDocKey,
  resolveHistoryPart,
  userPrefix,
} from "./keys";

const HASH = "0123456789abcdef";

describe("userPrefix", () => {
  it("scopes every key to users/<hash>/", () => {
    expect(userPrefix(HASH)).toBe(`users/${HASH}/`);
  });
});

describe("DOC_KINDS", () => {
  it("contains exactly the three synced documents", () => {
    expect([...DOC_KINDS]).toEqual([
      "settings",
      "history-watch",
      "history-collections",
    ]);
  });
});

describe("resolveDocKey", () => {
  it("maps the settings document under the user prefix", () => {
    expect(resolveDocKey("settings", HASH)).toBe(
      `users/${HASH}/settings-v1.json`,
    );
  });

  it("maps the watch history document under the user prefix", () => {
    expect(resolveDocKey("history-watch", HASH)).toBe(
      `users/${HASH}/history-watch-v1.json`,
    );
  });

  it("maps the collections history document under the user prefix", () => {
    expect(resolveDocKey("history-collections", HASH)).toBe(
      `users/${HASH}/history-collections-v1.json`,
    );
  });
});

describe("resolveHistoryPart", () => {
  it("defaults a missing part to watch", () => {
    expect(resolveHistoryPart(null)).toBe("watch");
  });

  it("defaults an empty part to watch", () => {
    expect(resolveHistoryPart("")).toBe("watch");
  });

  it("accepts the watch part", () => {
    expect(resolveHistoryPart("watch")).toBe("watch");
  });

  it("accepts the collections part", () => {
    expect(resolveHistoryPart("collections")).toBe("collections");
  });

  it("rejects an unknown part", () => {
    expect(resolveHistoryPart("favorites")).toBeNull();
    expect(resolveHistoryPart("WATCH")).toBeNull();
  });
});

describe("historyDocKind", () => {
  it("maps the watch part to the watch document kind", () => {
    expect(historyDocKind("watch")).toBe("history-watch");
  });

  it("maps the collections part to the collections document kind", () => {
    expect(historyDocKind("collections")).toBe("history-collections");
  });
});
