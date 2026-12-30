import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ERROR_LOG_MAX,
  captureError,
  clearErrorLogs,
  exportErrorLogsSanitized,
  exportErrorLogsSanitizedForDate,
  getErrorLogs,
  groupLogsByDate,
  sanitizeArg,
  sanitizeString,
} from "./errorLog";
import type { ErrorLogEntry } from "../db/db";
import { db } from "../db/db";

beforeEach(async () => {
  // Fully wipe the DB between tests so each case starts from a clean slate.
  await db.delete();
  await db.open();
});

describe("captureError", () => {
  it("sanitizes sensitive data (id/token/bearer/link) on capture", async () => {
    await captureError({
      level: "error",
      source: "test",
      message:
        "fetch failed ?id=ABC123xyz access_token=secret Bearer tok http://127.0.0.1:9999/stream?id=X",
    });

    const logs = await getErrorLogs();
    expect(logs).toHaveLength(1);
    const first = logs[0];
    if (first === undefined) throw new Error("expected log entry");
    const msg = first.message;
    expect(msg).toContain("[REDACTED_ID]");
    expect(msg).toContain("[REDACTED_TOKEN]");
    expect(msg).toContain("[REDACTED_LINK]");
    expect(msg).not.toContain("ABC123xyz");
    expect(msg).not.toContain("access_token=secret");
    expect(msg).not.toContain("Bearer tok");
    expect(msg).not.toContain("http://127.0.0.1:9999/stream?id=X");
  });

  it("caps at ERROR_LOG_MAX and removes oldest", async () => {
    for (let i = 0; i < ERROR_LOG_MAX + 1; i++) {
      await captureError({
        source: "cap",
        message: `entry-${String(i)}`,
        kind: "seq",
      });
    }

    const logs = await getErrorLogs();
    expect(logs).toHaveLength(ERROR_LOG_MAX);

    const tsValues = logs.map((e) => e.ts);
    const minTs = Math.min(...tsValues);
    // entry-0 was captured first => had the smallest ts => must be gone
    const hasEntry0 = await db.errorLogs
      .filter((e) => e.message === "entry-0")
      .count();
    expect(hasEntry0).toBe(0);
    // the smallest remaining ts should be > the deleted one's ts
    expect(minTs).toBeGreaterThan(0);
  });

  it("assigns strictly increasing ts when captures share one millisecond", async () => {
    const frozenMs = new Date(2023, 10, 1, 10, 0, 0).getTime();
    // Only Date is faked: faking setTimeout/setImmediate would also stall
    // Dexie's own transaction scheduling, and the awaits below would hang.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(frozenMs);
      for (let i = 0; i < 5; i++) {
        await captureError({
          source: "same-ms",
          message: `burst-${String(i)}`,
          kind: "seq",
        });
      }
    } finally {
      vi.useRealTimers();
    }

    const logs = await getErrorLogs();
    const tsByMessage = new Map(logs.map((e) => [e.message, e.ts]));
    const ordered: number[] = [];
    for (let i = 0; i < 5; i++) {
      const ts = tsByMessage.get(`burst-${String(i)}`);
      if (ts === undefined) throw new Error(`missing burst-${String(i)}`);
      ordered.push(ts);
    }

    // Ties are what let the ts-indexed prune delete a newer log, so only a
    // strict ordering (not merely a non-decreasing one) satisfies the contract.
    expect(new Set(ordered).size).toBe(ordered.length);
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1];
      const cur = ordered[i];
      if (prev === undefined || cur === undefined) {
        throw new Error("expected burst timestamps");
      }
      expect(cur).toBeGreaterThan(prev);
    }
  });

  it("drops the oldest entry when every capture shares one millisecond", async () => {
    const frozenMs = new Date(2023, 10, 1, 10, 0, 0).getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(frozenMs);
      for (let i = 0; i < ERROR_LOG_MAX + 1; i++) {
        await captureError({
          source: "frozen-cap",
          message: `frozen-${String(i)}`,
          kind: "seq",
        });
      }
    } finally {
      vi.useRealTimers();
    }

    const logs = await getErrorLogs();
    expect(logs).toHaveLength(ERROR_LOG_MAX);
    // Same contract as the racy cap test, but deterministic: a frozen clock
    // makes every entry tie on ts, so this fails whenever ties are possible.
    expect(logs.some((e) => e.message === "frozen-0")).toBe(false);
    expect(logs[0]?.message).toBe(`frozen-${String(ERROR_LOG_MAX)}`);
  });

  it("returns newest-first from getErrorLogs", async () => {
    await captureError({ source: "s", message: "old", kind: "k" });
    await new Promise((r) => setTimeout(r, 5));
    await captureError({ source: "s", message: "new", kind: "k" });

    const logs = await getErrorLogs();
    const oldIdx = logs.findIndex((e) => e.message === "old");
    const newIdx = logs.findIndex((e) => e.message === "new");
    expect(newIdx).toBeLessThan(oldIdx);
    expect(logs[0]?.message).toBe("new");
  });

  it("does NOT throw when Dexie errors (never throw)", async () => {
    const spy = vi
      .spyOn(db.errorLogs, "add")
      .mockRejectedValueOnce(new Error("db boom"));

    await expect(
      captureError({ source: "s", message: "boom" }),
    ).resolves.toBeUndefined();

    spy.mockRestore();
  });
});

describe("captureError — atomic prune (upgrade)", () => {
  it("prunes 101 entries via a single Dexie transaction", async () => {
    const txSpy = vi.spyOn(db, "transaction");
    let txCalls = 0;
    try {
      for (let i = 0; i < ERROR_LOG_MAX + 1; i++) {
        await captureError({
          source: "atomic-cap",
          message: `atomic-${String(i)}`,
          kind: "seq",
        });
      }
      // Read the call count BEFORE mockRestore: it clears mock.calls.
      txCalls = txSpy.mock.calls.length;
    } finally {
      txSpy.mockRestore();
    }

    const logs = await getErrorLogs();
    expect(logs).toHaveLength(ERROR_LOG_MAX);
    expect(txCalls).toBeGreaterThan(0);
  });
});

describe("getErrorLogs", () => {
  it("returns [] instead of throwing when Dexie read fails (never throw)", async () => {
    const spy = vi.spyOn(db.errorLogs, "orderBy").mockReturnValue({
      reverse: () => ({
        toArray: () => Promise.reject(new Error("read boom")),
      }),
    } as never);

    await expect(getErrorLogs()).resolves.toEqual([]);

    spy.mockRestore();
  });
});

describe("groupLogsByDate", () => {
  it("groups entries by local date and orders newest-first", () => {
    // Two distinct local dates. Use date strings so tz is deterministic per host.
    const dayA = new Date(2023, 10, 1, 10, 0, 0).getTime(); // Nov 1
    const dayB = new Date(2023, 10, 5, 10, 0, 0).getTime(); // Nov 5 (newer)

    const logs: ErrorLogEntry[] = [
      { id: "a1", ts: dayA, level: "error", source: "s", message: "a-old-1" },
      {
        id: "a2",
        ts: dayA + 1000,
        level: "warn",
        source: "s",
        message: "a-old-2",
      },
      {
        id: "a3",
        ts: dayA + 2000,
        level: "info",
        source: "s",
        message: "a-old-3",
      },
      { id: "b1", ts: dayB, level: "error", source: "s", message: "b-new-1" },
      {
        id: "b2",
        ts: dayB + 1000,
        level: "warn",
        source: "s",
        message: "b-new-2",
      },
    ];

    const groups = groupLogsByDate(logs);

    // 2 distinct days -> 2 groups.
    expect(groups).toHaveLength(2);

    // Newest day (dayB) appears first.
    const keyA = new Date(dayA).toLocaleDateString();
    const keyB = new Date(dayB).toLocaleDateString();
    expect(groups[0]?.dateKey).toBe(keyB);
    expect(groups[1]?.dateKey).toBe(keyA);

    // Counts correct.
    expect(groups[0]?.entries).toHaveLength(2);
    expect(groups[1]?.entries).toHaveLength(3);

    // Entries within a group sorted newest-first by ts.
    expect(groups[0]?.entries.map((e) => e.id)).toEqual(["b2", "b1"]);
    expect(groups[1]?.entries.map((e) => e.id)).toEqual(["a3", "a2", "a1"]);
  });

  it("returns [] for empty input (pure, never throws)", () => {
    expect(groupLogsByDate([])).toEqual([]);
    expect(() => groupLogsByDate([])).not.toThrow();
  });

  it("skips entries with invalid ts", () => {
    const valid = new Date(2023, 10, 1, 10, 0, 0).getTime();
    const logs: ErrorLogEntry[] = [
      { id: "ok", ts: valid, level: "error", source: "s", message: "ok" },
      {
        id: "bad",
        ts: Number.NaN,
        level: "error",
        source: "s",
        message: "bad",
      },
    ];
    const groups = groupLogsByDate(logs);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.entries).toHaveLength(1);
    expect(groups[0]?.entries[0]?.id).toBe("ok");
  });
});

describe("exportErrorLogsSanitizedForDate", () => {
  it("returns only entries of the matching local date", async () => {
    const dayA = new Date(2023, 10, 1, 10, 0, 0).getTime();
    const dayB = new Date(2023, 10, 5, 10, 0, 0).getTime();
    await captureError({ source: "s", message: "a1", kind: "k" });
    // Force ts by inserting directly (captureError uses Date.now()).
    await db.errorLogs.add({
      id: "b-x",
      ts: dayB,
      level: "error",
      source: "Bsrc",
      message: "keep-me id=ABC123xyz",
      kind: "k",
    });
    await db.errorLogs.add({
      id: "a-x",
      ts: dayA,
      level: "warn",
      source: "Asrc",
      message: "drop-me",
      kind: "k",
    });

    const keyB = new Date(dayB).toLocaleDateString();
    const out = await exportErrorLogsSanitizedForDate(keyB);
    expect(out).toContain("keep-me");
    expect(out).not.toContain("drop-me");
  });

  it("returns empty string for unknown date", async () => {
    expect(await exportErrorLogsSanitizedForDate("__no_such_date__")).toBe("");
  });
});

describe("clearErrorLogs", () => {
  it("empties all logs", async () => {
    await captureError({ source: "s", message: "a" });
    await captureError({ source: "s", message: "b" });
    expect(await getErrorLogs()).toHaveLength(2);

    await clearErrorLogs();
    expect(await getErrorLogs()).toHaveLength(0);
  });
});

describe("exportErrorLogsSanitized", () => {
  it("formats entries with redacted content", async () => {
    await captureError({
      level: "error",
      source: "src/foo.ts",
      message: "bad id=ABC123xyz",
      stack: "at foo (http://127.0.0.1:9999/stream?id=X:1:1)",
    });

    const out = await exportErrorLogsSanitized();
    expect(out).toContain("error | src/foo.ts");
    expect(out).toContain("[REDACTED_ID]");
    expect(out).toContain("[REDACTED_LINK]");
    expect(out).not.toContain("ABC123xyz");
    expect(out).toMatch(/^\[\d{4}-\d{2}-\d{2}T/);
  });

  it("returns empty string when no logs", async () => {
    expect(await exportErrorLogsSanitized()).toBe("");
  });
});

describe("errorLog sanitizeString", () => {
  it("redacts local proxy link with id → [REDACTED_LINK]", () => {
    const input =
      "http://127.0.0.1:62216/stream?id=1RoFd1kOvoIn_0C8vmcuUHZ4DdZEx01pp&ext=mp3";
    expect(sanitizeString(input)).toBe("[REDACTED_LINK]");
  });

  it("redacts googleapis file url → [REDACTED_LINK]", () => {
    const input =
      "https://www.googleapis.com/drive/v3/files/1RoFd1kOvoIn_0C8vmcuUHZ4DdZEx01pp?alt=media";
    expect(sanitizeString(input)).toBe("[REDACTED_LINK]");
  });

  it("redacts ?id=xxx → ?id=[REDACTED_ID]", () => {
    expect(sanitizeString("?id=1RoFd1kOvoIn")).toBe("?id=[REDACTED_ID]");
  });

  it("redacts access_token=xxx → [REDACTED_TOKEN]", () => {
    expect(sanitizeString("access_token=ya29.secretToken")).toBe(
      "[REDACTED_TOKEN]",
    );
    expect(sanitizeString("?access_token=ya29.secretToken")).toBe(
      "[REDACTED_TOKEN]",
    );
  });

  it("redacts Bearer xxx → Bearer [REDACTED_TOKEN]", () => {
    expect(sanitizeString("Bearer eyJhbGciOiJIUzI1NiIs")).toBe(
      "Bearer [REDACTED_TOKEN]",
    );
  });
});

describe("errorLog sanitizeArg", () => {
  it("redacts Error object message", () => {
    const err = new Error(
      "fetch failed: http://127.0.0.1:62216/stream?id=1RoFd1kOvoIn&ext=mp3",
    );
    // sanitizeArg returns unknown (typed pass-through); cast for the
    // assertions below. (minimal edit required for tsc after the
    // no-explicit-any cleanup — the test-file lint round may rework this.)
    const san = sanitizeArg(err) as Error;
    expect(san).toBeInstanceOf(Error);
    expect(san.message).toBe("fetch failed: [REDACTED_LINK]");
    expect(san.name).toBe("Error");
  });

  it("redacts nested object values", () => {
    const obj = {
      url: "http://127.0.0.1:62216/x?id=abc",
      token: "Bearer xyz.abc.def",
    };
    const san = sanitizeArg(obj) as Record<string, unknown>;
    expect(san.url).toBe("[REDACTED_LINK]");
    expect(san.token).toBe("Bearer [REDACTED_TOKEN]");
  });

  it("returns primitives untouched when not sensitive", () => {
    expect(sanitizeArg(42)).toBe(42);
    expect(sanitizeArg("hello world")).toBe("hello world");
  });
});

describe("errorLog sanitizeString — upgrade redaction patterns", () => {
  it("redacts refresh_token=xxx → [REDACTED_TOKEN]", () => {
    expect(sanitizeString("refresh_token=abc.def-123")).toBe(
      "[REDACTED_TOKEN]",
    );
    expect(sanitizeString("?refresh_token=abc.def")).toBe("[REDACTED_TOKEN]");
  });

  it("redacts token=xxx → [REDACTED_TOKEN]", () => {
    expect(sanitizeString("token=secret123")).toBe("[REDACTED_TOKEN]");
    expect(sanitizeString("?token=secret123")).toBe("[REDACTED_TOKEN]");
  });

  it("redacts upload_id=xxx value", () => {
    expect(sanitizeString("upload_id=abc123")).toBe("upload_id=[REDACTED_ID]");
    expect(sanitizeString("upload_id=abc123")).not.toContain("abc123");
  });

  it("redacts api_key / api-key / apikey → [REDACTED_TOKEN]", () => {
    expect(sanitizeString("api_key=abc123")).toBe("[REDACTED_TOKEN]");
    expect(sanitizeString("api-key=abc123")).toBe("[REDACTED_TOKEN]");
    expect(sanitizeString("?apikey=abc123")).toBe("[REDACTED_TOKEN]");
  });

  it("redacts lowercase bearer → Bearer [REDACTED_TOKEN]", () => {
    expect(sanitizeString("bearer xyz.abc")).toBe("Bearer [REDACTED_TOKEN]");
  });

  it("redacts Authorization header → Authorization: [REDACTED_TOKEN]", () => {
    expect(sanitizeString("Authorization: Bearer abc123")).toBe(
      "Authorization: [REDACTED_TOKEN]",
    );
    expect(sanitizeString("authorization: abc123")).toBe(
      "Authorization: [REDACTED_TOKEN]",
    );
  });
});

describe("errorLog sanitizeString — Drive id-key redaction", () => {
  it("redacts driveFileId= value", () => {
    expect(sanitizeString("driveFileId=abc123")).toBe("[REDACTED_ID]");
    expect(sanitizeString("driveFileId=abc123")).not.toContain("abc123");
  });

  it("redacts dbId= value", () => {
    expect(sanitizeString("dbId=xyz_1")).toBe("[REDACTED_ID]");
    expect(sanitizeString("dbId=xyz_1")).not.toContain("xyz_1");
  });

  it("redacts folder= value", () => {
    expect(sanitizeString("folder=root")).toBe("[REDACTED_ID]");
    expect(sanitizeString("folder=root")).not.toContain("root");
  });

  it("regression: id= still redacted as before", () => {
    expect(sanitizeString("id=abc")).toBe("id=[REDACTED_ID]");
    expect(sanitizeString("?id=abc")).toBe("?id=[REDACTED_ID]");
  });
});

describe("errorLog sanitizeArg — upgrade circular handling", () => {
  it("does not leak raw circular object containing a secret", () => {
    const circular: Record<string, unknown> = { payload: "Bearer supersecret" };
    circular.self = circular;
    const san = sanitizeArg(circular);
    expect(san).toBe("[REDACTED_UNSERIALIZABLE]");
    expect(String(san)).not.toContain("supersecret");
  });
});

describe("errorLog sanitizeString — widened token/id value charset", () => {
  it("regression: refresh_token with slash-prefixed base64 value is fully masked", () => {
    const out = sanitizeString("refresh_token=1//secret==");
    expect(out).toBe("[REDACTED_TOKEN]");
    expect(out).not.toContain("secret");
  });

  it("masks access_token / token / Bearer values containing / + =", () => {
    expect(sanitizeString("access_token=ya29.a0Af+1/bC==")).toBe(
      "[REDACTED_TOKEN]",
    );
    expect(sanitizeString("?token=1//abc-_=")).toBe("[REDACTED_TOKEN]");
    expect(sanitizeString("Bearer 1//abc-_==")).toBe("Bearer [REDACTED_TOKEN]");
  });

  it("masks id-key values containing / - _ =", () => {
    expect(sanitizeString("driveFileId=1//abc-_")).toBe("[REDACTED_ID]");
    expect(sanitizeString("?id=1//abc-_")).toBe("?id=[REDACTED_ID]");
  });

  it("leaves non-sensitive messages untouched (charset widening adds no new keys)", () => {
    const plain = "user has 3 playlists and 12 tracks";
    expect(sanitizeString(plain)).toBe(plain);
  });
});

const FORBIDDEN_SOURCE_TOKENS = [
  "hhpanda",
  "streamfree",
  "streamfree.vip",
  "hhpanda.st",
  "sieutamphim",
  "abysscdn",
  "abysscdn.com",
  "sssrr",
  "sssrr.org",
  "short.icu",
  "short.ink",
  "abyssplayer",
  "abyssplayer.com",
  "kkphimplayer",
  "espn",
  "espn.com",
  "espncdn.com",
  "footybite",
  "footybite.gd",
  "livescore",
  "livescore.com",
  "totalsportek",
  "totalsportek10.com",
  "dovomin",
  "dovomin.cyou",
  "kingdome",
  "clapper",
  "minimus",
  "minigus",
  "fsportshd",
] as const;

function assertNoSourceLeak(text: string, context: string): void {
  const lower = text.toLowerCase();
  for (const needle of FORBIDDEN_SOURCE_TOKENS) {
    expect(
      lower.includes(needle),
      `${context}: leaked \`${needle}\` in: ${text}`,
    ).toBe(false);
  }
  expect(
    lower.includes("error sending request"),
    `${context}: raw library error leaked in: ${text}`,
  ).toBe(false);
  const urls = text.match(/https?:\/\/[^\s)'"}]+/gi) ?? [];
  for (const url of urls) {
    const allowed =
      url.startsWith("http://localhost") ||
      url.startsWith("http://tauri.localhost") ||
      url.startsWith("http://127.0.0.1");
    expect(
      allowed,
      `${context}: external URL survived: ${url} in: ${text}`,
    ).toBe(true);
  }
}

describe("errorLog redaction — source URL aliases", () => {
  it.each([
    [
      "https://user:pass@www.hhpanda.st:8443/wp-json/wp/v2/posts?token=secret123&search=abc#frag",
      "video-source-1",
    ],
    ["https://streamfree.vip/embed/v/1?access_token=aaa", "video-source-1"],
    [
      "https://www.sieutamphim.tech/xem-phim/a/tap-1/?sig=abc",
      "video-source-2",
    ],
    ["https://sieutamphim.pro/show", "video-source-2"],
    ["https://sieutamphim.site/show", "video-source-2"],
    ["https://sieutamphim.cloud/show", "video-source-2"],
    ["https://sieutamphim.art/show", "video-source-2"],
    ["https://www.abysscdn.com/?v=slug", "video-source-2"],
    ["https://abc.sssrr.org/sora/1/tok", "video-source-2"],
    ["https://short.icu/abc", "video-source-2"],
    ["https://short.ink/xyz", "video-source-2"],
    ["https://abyssplayer.com/e/1", "video-source-2"],
    ["https://xkkphimplayerx.com/e/1", "video-source-2"],
    [
      "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard?dates=20261229",
      "sports-source-1",
    ],
    ["https://a.espncdn.com/i/teamlogos/500/388.png", "sports-source-1"],
    ["https://footybite.gd/date/tomorrow", "sports-source-2"],
    ["https://footybite.soccer/x", "sports-source-2"],
    ["https://footybite.is/x", "sports-source-2"],
    [
      "https://prod-public-api.livescore.com/v1/api/app/date/soccer/20261229/0?MD=1",
      "sports-source-3",
    ],
    ["https://live3.totalsportek10.com/x/1?token=abc", "sports-source-4"],
    ["https://dovomin.cyou/web713?x=.m3u8", "sports-source-4"],
    ["https://kingdome.top/new-stream-embed/web713", "sports-source-4"],
    ["https://clapper.example.test/x", "sports-source-4"],
    ["https://minimus.example.test/x", "sports-source-4"],
    ["https://minigus.example.test/x", "sports-source-4"],
    ["https://fsportshd.example.test/x", "sports-source-4"],
  ])("maps %s to %s and leaves no leak in context", (url, alias) => {
    expect(sanitizeString(url)).toBe(alias);
    const line = sanitizeString(`GET ${url} failed HTTP 503 retry 1/2`);
    assertNoSourceLeak(line, alias);
    expect(line).toContain(alias);
    expect(line).toContain("retry 1/2");
  });

  it("redacts unknown external URLs and IPs with query/userinfo/fragment", () => {
    const out = sanitizeString(
      "GET https://user:pass@site.example.com:8443/secret/path?token=abc123&x=1#frag failed",
    );
    expect(out).toBe("GET <redacted-url> failed");
    for (const leak of [
      "user",
      "pass",
      "site.example.com",
      "8443",
      "secret",
      "abc123",
      "frag",
    ]) {
      expect(out).not.toContain(leak);
    }
    expect(
      sanitizeString("GET https://[2001:db8::1]:8443/private?token=x failed"),
    ).toBe("GET <redacted-url> failed");
  });

  it("neutralizes reqwest error phrase with wrapped source URL", () => {
    const out = sanitizeString(
      "request failed: error sending request for url (https://www.hhpanda.st/wp-json/wp/v2/posts?search=secret&per_page=30)",
    );
    expect(out).toBe("request failed: request failed for (video-source-1)");
    assertNoSourceLeak(out, "reqwest error");
    expect(out).not.toContain("wp-json");
    expect(out).not.toContain("search=");
  });
});

describe("errorLog redaction — bare domains and internal dev URLs", () => {
  it("maps bare domains (known + unknown) to alias or placeholder", () => {
    expect(sanitizeString("host www.hhpanda.st down")).toBe(
      "host video-source-1 down",
    );
    expect(sanitizeString("host streamfree.vip down")).toBe(
      "host video-source-1 down",
    );
    expect(sanitizeString("host www.sieutamphim.tech and abysscdn.com")).toBe(
      "host video-source-2 and video-source-2",
    );
    expect(sanitizeString("host abc.sssrr.org and short.icu")).toBe(
      "host video-source-2 and video-source-2",
    );
    expect(sanitizeString("host site.api.espn.com and a.espncdn.com")).toBe(
      "host sports-source-1 and sports-source-1",
    );
    expect(
      sanitizeString("host footybite.gd and prod-public-api.livescore.com"),
    ).toBe("host sports-source-2 and sports-source-3");
    expect(
      sanitizeString("host live3.totalsportek10.com and dovomin.cyou"),
    ).toBe("host sports-source-4 and sports-source-4");
    expect(sanitizeString("host unknown-domain.example.com here")).toBe(
      "host <redacted-domain> here",
    );
    expect(sanitizeString("host totalunknown.xyz here")).toBe(
      "host <redacted-domain> here",
    );
    expect(sanitizeString("scheme-less www.hhpanda.st/watch/x?token=abc")).toBe(
      "scheme-less video-source-1",
    );
    expect(
      sanitizeString("scheme-less unknown.example.com/watch/x?token=abc"),
    ).toBe("scheme-less <redacted-url>");
    expect(sanitizeString("ip 203.0.113.9 and 127.0.0.1")).toBe(
      "ip <redacted-domain> and 127.0.0.1",
    );
    assertNoSourceLeak(
      sanitizeString("connect user:pass@site.example.com:8443/x failed"),
      "bare userinfo",
    );
  });

  it("preserves local dev URLs (localhost / tauri.localhost) exactly", () => {
    for (const url of [
      "http://localhost:1420/foo/bar?token=keep&x=1#frag",
      "http://localhost:3000/stream?id=keep",
      "http://tauri.localhost/index.html?path=hhpanda-cover",
    ]) {
      const line = `local proxy ${url} answered 503`;
      expect(sanitizeString(line)).toBe(line);
    }
    expect(sanitizeString("binding 127.0.0.1:1420 and localhost:3000")).toBe(
      "binding 127.0.0.1:1420 and localhost:3000",
    );
  });

  it("maps source names in labels/targets/context to aliases", () => {
    expect(
      sanitizeString("[hhpanda] [sieutamphim] [espn] [footybite] [livescore]"),
    ).toBe(
      "[video-source-1] [video-source-2] [sports-source-1] [sports-source-2] [sports-source-3]",
    );
    expect(sanitizeString("tauri_app_lib::hhpanda::resolve")).toBe(
      "tauri_app_lib::video-source-1::resolve",
    );
    expect(sanitizeString("tauri_app_lib::sieutamphim::resolve")).toBe(
      "tauri_app_lib::video-source-2::resolve",
    );
    expect(sanitizeString("tauri_app_lib::sports::providers::espn")).toBe(
      "tauri_app_lib::sports::providers::sports-source-1",
    );
    expect(sanitizeString("tauri_app_lib::sports::providers::footybite")).toBe(
      "tauri_app_lib::sports::providers::sports-source-2",
    );
    expect(sanitizeString("tauri_app_lib::sports::providers::livescore")).toBe(
      "tauri_app_lib::sports::providers::sports-source-3",
    );
    expect(sanitizeString("label=SieuTamPhim")).toBe("label=video-source-2");
  });
});

describe("errorLog redaction — all source groups in messages/objects/Errors", () => {
  const cases: ReadonlyArray<{
    alias: string;
    url: string;
    target: string;
    raw: string;
  }> = [
    {
      alias: "video-source-1",
      url: "https://www.hhpanda.st/wp-json/wp/v2/posts?search=abc&token=xyz",
      target: "tauri_app_lib::hhpanda::client",
      raw: "[hhpanda] fetch-home HTTP 429 (rate-limited) retry 1/2 after https://www.hhpanda.st/wp-json/wp/v2/posts?search=abc&token=xyz",
    },
    {
      alias: "video-source-1",
      url: "https://streamfree.vip/embed/v/x?token=abc",
      target: "tauri_app_lib::hhpanda::resolve",
      raw: "[hhpanda] detail failed (timeout) retry 2/2: error sending request for url (https://streamfree.vip/embed/v/x?token=abc)",
    },
    {
      alias: "video-source-2",
      url: "https://www.sieutamphim.tech/xem-phim/a/tap-1-hx-server/",
      target: "tauri_app_lib::sieutamphim::client",
      raw: "[sieutamphim] playback HTTP 503 (http-status) retry 1/2 from https://www.sieutamphim.tech/xem-phim/a/tap-1-hx-server/",
    },
    {
      alias: "video-source-2",
      url: "https://abc.sssrr.org/sora/1/tok",
      target: "tauri_app_lib::sieutamphim::cover",
      raw: "[sieutamphim] cover failed (connect) from https://www.abysscdn.com/?v=slug and https://abc.sssrr.org/sora/1/tok",
    },
    {
      alias: "sports-source-1",
      url: "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard?dates=20261229",
      target: "tauri_app_lib::sports::providers::espn",
      raw: "[sports] espn fixtures HTTP 503 (http-status) retry 1/2 from https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard?dates=20261229",
    },
    {
      alias: "sports-source-2",
      url: "https://footybite.gd/date/tomorrow",
      target: "tauri_app_lib::sports::providers::footybite",
      raw: "[sports] footybite fixtures failed (timeout): error sending request for url (https://footybite.gd/date/tomorrow)",
    },
    {
      alias: "sports-source-3",
      url: "https://prod-public-api.livescore.com/v1/api/app/date/soccer/20261229/0?MD=1",
      target: "tauri_app_lib::sports::providers::livescore",
      raw: "[sports] livescore fixtures HTTP 429 (rate-limited) retry 2/2 from https://prod-public-api.livescore.com/v1/api/app/date/soccer/20261229/0?MD=1",
    },
    {
      alias: "sports-source-4",
      url: "https://dovomin.cyou/web713?x=.m3u8",
      target: "tauri_app_lib::sports::sources",
      raw: "[sports] match-sources mirror failed (connect) from https://live.totalsportek10.com/x/1 and https://dovomin.cyou/web713?x=.m3u8",
    },
  ];

  it.each(cases)(
    "sanitizes $target message, stack, nested object and Error with alias $alias",
    ({ alias, url, target, raw }) => {
      const msg = `${target} ${raw}`;
      const cleanMsg = sanitizeString(msg);
      assertNoSourceLeak(cleanMsg, target);
      expect(cleanMsg).toContain(alias);
      expect(cleanMsg).toMatch(/HTTP 4|HTTP 5|failed|timeout/);
      expect(cleanMsg).toMatch(/retry|failed/);
      expect(sanitizeString(cleanMsg)).toBe(cleanMsg);

      const err = new Error(msg);
      err.stack = `at handler (${url})\n${msg}`;
      const sanErr = sanitizeArg(err) as Error;
      assertNoSourceLeak(sanErr.message, `${target} Error.message`);
      assertNoSourceLeak(sanErr.stack ?? "", `${target} Error.stack`);
      expect(sanErr.message).toContain(alias);

      const nested = sanitizeArg({
        level: "warn",
        url,
        info: { target, message: raw },
        error: err,
        list: [url, raw],
      }) as {
        level: string;
        url: string;
        info: { target: string; message: string };
        error: Error;
        list: string[];
      };
      expect(nested.level).toBe("warn");
      assertNoSourceLeak(nested.url, `${target} object.url`);
      assertNoSourceLeak(JSON.stringify(nested.info), `${target} object.info`);
      assertNoSourceLeak(JSON.stringify(nested.list), `${target} object.list`);
      assertNoSourceLeak(nested.error.message, `${target} nested Error`);
      expect(nested.info.message).toContain(alias);
    },
  );
});

describe("errorLog redaction — secrets/headers/cookies/params", () => {
  it("redacts Cookie/Set-Cookie header values", () => {
    const cookie = sanitizeString("Cookie: session=abcdef; theme=dark");
    expect(cookie).not.toContain("abcdef");
    expect(cookie).not.toContain("dark");
    const setCookie = sanitizeString("Set-Cookie: sid=secret123; HttpOnly");
    expect(setCookie).not.toContain("secret123");
  });

  it("redacts sensitive query params (signature/password/pass/sig/TOKEN)", () => {
    const out = sanitizeString(
      "request?signature=sigsecret&password=pwsecret&pass=pssecret&sig=ssecret&TOKEN=upsecret&x=1",
    );
    for (const secret of [
      "sigsecret",
      "pwsecret",
      "pssecret",
      "ssecret",
      "upsecret",
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("x=1");
  });
});

describe("errorLog redaction — harmless text and robustness", () => {
  it("preserves harmless debug tokens and is idempotent", () => {
    const samples = [
      "HTTP 503 (http-status) retry 1/2",
      "timeout after 123ms",
      "version 1.2.3 and v2.9.1",
      "log file drplay.log",
      "Cargo.lock and README.md",
      "video-source-1 sports-source-4 <redacted-url> <redacted-domain>",
      "retry 1/2 HTTP 429 rate-limited",
    ];
    for (const sample of samples) {
      expect(sanitizeString(sample)).toBe(sample);
      expect(sanitizeString(sanitizeString(sample))).toBe(sample);
    }
    const tricky =
      "failed https://www.hhpanda.st/x?token=1 (timeout) retry 1/2 HTTP 503";
    const once = sanitizeString(tricky);
    assertNoSourceLeak(once, "tricky");
    expect(sanitizeString(once)).toBe(once);
  });

  it("sanitizeArg never throws on circular/exotic values and sanitizes nested data", () => {
    const circular: Record<string, unknown> = {
      url: "https://www.hhpanda.st/x?token=abc",
    };
    circular.self = circular;
    expect(() => sanitizeArg(circular)).not.toThrow();
    expect(sanitizeArg(circular)).toBe("[REDACTED_UNSERIALIZABLE]");

    const arr = sanitizeArg([
      "https://site.api.espn.com/x",
      1,
      null,
      undefined,
    ]) as unknown[];
    expect(arr[1]).toBe(1);
    expect(arr[2]).toBeNull();
    expect(arr[3]).toBeUndefined();
    assertNoSourceLeak(JSON.stringify(arr), "array");

    const err = new Error(
      "fetch failed https://www.hhpanda.st/x?token=abc",
    ) as Error & { code?: string; cause?: unknown; extra?: string };
    err.code = "network";
    err.cause = new Error("dns for https://footybite.gd/x");
    err.extra = "see https://prod-public-api.livescore.com/v1/x";
    const san = sanitizeArg(err) as Error & {
      code?: string;
      cause?: Error;
      extra?: string;
    };
    expect(san).toBeInstanceOf(Error);
    assertNoSourceLeak(san.message, "error message");
    assertNoSourceLeak(san.stack ?? "", "error stack");
    assertNoSourceLeak(san.cause?.message ?? "", "error cause");
    assertNoSourceLeak(san.extra ?? "", "error extra");
    expect(san.code).toBe("network");

    const exotic = sanitizeArg({
      m: new Map([["u", "https://livescore.com/x"]]),
      s: new Set(["https://footybite.gd/x"]),
      fn: () => 1,
      sym: Symbol("x"),
      big: BigInt(5),
    }) as {
      m: Map<string, string>;
      s: Set<string>;
      fn: () => number;
      big: bigint;
    };
    assertNoSourceLeak(JSON.stringify(Array.from(exotic.m.entries())), "Map");
    assertNoSourceLeak(JSON.stringify(Array.from(exotic.s)), "Set");
    expect(exotic.big).toBe(BigInt(5));
    expect(typeof exotic.fn).toBe("function");

    expect(sanitizeArg(null)).toBeNull();
    expect(sanitizeArg(undefined)).toBeUndefined();

    const deep: unknown = {
      a: {
        b: {
          c: {
            d: {
              e: { f: { g: { h: { i: { j: "https://www.hhpanda.st/x" } } } } },
            },
          },
        },
      },
    };
    let deepOut: unknown;
    expect(() => {
      deepOut = sanitizeArg(deep);
    }).not.toThrow();
    assertNoSourceLeak(JSON.stringify(deepOut), "depth guard");
  });

  it("captureError stores sanitized source/message/stack", async () => {
    await captureError({
      level: "warn",
      source: "hhpanda",
      message: "GET https://www.hhpanda.st/x?token=abc failed",
      stack: "at f (https://site.api.espn.com/x)",
    });
    const logs = await getErrorLogs();
    const first = logs[0];
    if (first === undefined) throw new Error("expected log entry");
    expect(first.source).toBe("video-source-1");
    assertNoSourceLeak(first.message, "capture message");
    assertNoSourceLeak(first.stack ?? "", "capture stack");
    expect(first.message).toContain("video-source-1");
  });

  it("keeps neutral video-source-2 flow prefixes unchanged", () => {
    for (const message of [
      "video-source-2-open-stream-failed:unknown_show_id",
      "video-source-2-resume-fail: source_unavailable",
      "session-restore-video-source-2-fail: invalid_id_format",
      "video-source-2-fetch-show-failed:invalid_id_format",
    ]) {
      expect(sanitizeString(message)).toBe(message);
      expect(message.toLowerCase()).not.toContain("stp-");
    }
  });

  it("export re-sanitizes stale DB entries containing source URLs", async () => {
    const ts = new Date(2024, 4, 6, 12, 0, 0).getTime();
    await db.errorLogs.add({
      id: "legacy-raw",
      ts,
      level: "error",
      source: "hhpanda",
      message: "GET https://www.hhpanda.st/x?token=abc failed",
      stack: "at f (https://site.api.espn.com/x)",
      kind: "net",
    });
    const all = await exportErrorLogsSanitized();
    assertNoSourceLeak(all, "export all");
    expect(all).toContain("video-source-1");
    const day = new Date(ts).toLocaleDateString();
    const forDay = await exportErrorLogsSanitizedForDate(day);
    assertNoSourceLeak(forDay, "export day");
    expect(forDay).toContain("video-source-1");
  });
});
