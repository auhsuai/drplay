// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterDto } from "./types";
import {
  classifyChapterDtos,
  containerHintForTrack,
  containerHintFromName,
  isFileVerdict,
  loadChaptersForTrack,
  READ_CHAPTERS_COMMAND,
} from "./reader";
import { db } from "../../db/db";
import { USER_EMAIL_KEY } from "../storageKeys";

/**
 * The reader's job is a CACHE in front of one Tauri command, so both edges are
 * mocked: `invoke` (the network) and the engine's port accessor. Everything in
 * between — the key, the negative entry, the invalidation — is the real code
 * against a real (fake) IndexedDB.
 */
const { invokeMock, audioMock, captureErrorMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  audioMock: { getProxyPort: vi.fn(), getProxyCapability: vi.fn() },
  captureErrorMock: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));
vi.mock("../errorLog", () => ({ captureError: captureErrorMock }));

const EMAIL = "listener@example.com";
const TRACK_ID = "track-1";
const FILE_SIZE = 1024;
const MODIFIED = "2026-01-01T00:00:00.000Z";

/**
 * One chapter as the Rust command serialises it.
 *
 * `titles` deliberately FOLLOWS the `title` override: every consumer picks the
 * display title out of `titles`, so a factory that let the two disagree would
 * make each test assert against a value the code under test never sees.
 */
function dto(overrides: Partial<ChapterDto> = {}): ChapterDto {
  const title = overrides.title ?? "Intro";
  return {
    title,
    start: 0,
    end: 90,
    duration: 1400,
    titles: overrides.titles ?? [{ title, language: "eng" }],
    ...overrides,
  };
}

function setUser(email: string | null): void {
  if (email === null) localStorage.removeItem(USER_EMAIL_KEY);
  else localStorage.setItem(USER_EMAIL_KEY, email);
}

/** The load call under test, with the file identity this suite keys on. */
function load(
  overrides: {
    fileSize?: number;
    modifiedTime?: string;
    locale?: string;
    trackDuration?: number | undefined;
  } = {},
) {
  return loadChaptersForTrack({
    trackId: TRACK_ID,
    fileSize: overrides.fileSize ?? FILE_SIZE,
    modifiedTime: overrides.modifiedTime ?? MODIFIED,
    containerHint: "mkv",
    locale: overrides.locale ?? "en",
    trackDuration: overrides.trackDuration,
    cachedAt: 1_700_000_000_000,
  });
}

beforeEach(async () => {
  invokeMock.mockReset();
  audioMock.getProxyPort.mockReset();
  audioMock.getProxyPort.mockResolvedValue(45678);
  audioMock.getProxyCapability.mockReset();
  audioMock.getProxyCapability.mockResolvedValue("test-capability");
  captureErrorMock.mockReset();
  setUser(EMAIL);
  await db.chapters.clear();
});

afterEach(async () => {
  await db.chapters.clear();
  setUser(null);
});

describe("loadChaptersForTrack — cache behaviour", () => {
  it("invokes read_chapters with the port, the size and the container hint", async () => {
    invokeMock.mockResolvedValue([dto()]);

    await load();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith(READ_CHAPTERS_COMMAND, {
      trackId: TRACK_ID,
      port: 45678,
      capability: "test-capability",
      fileSize: FILE_SIZE,
      containerHint: "mkv",
      // No duration supplied: null tells the Rust side to read the file's own
      // Info for the last chapter's end.
      trackDuration: null,
    });
  });

  it("forwards the player's duration so the reader can skip the Info round trips", async () => {
    invokeMock.mockResolvedValue([dto()]);

    await loadChaptersForTrack({
      trackId: TRACK_ID,
      fileSize: FILE_SIZE,
      modifiedTime: MODIFIED,
      containerHint: "mkv",
      locale: "en",
      trackDuration: 1418.048,
      cachedAt: 1_700_000_000_000,
    });

    expect(invokeMock).toHaveBeenCalledWith(
      READ_CHAPTERS_COMMAND,
      expect.objectContaining({ trackDuration: 1418.048 }),
    );
  });

  it("sends null (not a bogus number) for an unusable caller duration", async () => {
    invokeMock.mockResolvedValue([dto()]);

    await loadChaptersForTrack({
      trackId: TRACK_ID,
      fileSize: FILE_SIZE,
      modifiedTime: MODIFIED,
      containerHint: "mkv",
      locale: "en",
      // A duration of NaN/Infinity is not a track length. Forwarding it would
      // make the Rust side compute an `end` from garbage; `null` makes it fall
      // back to the file's own Info instead.
      trackDuration: Number.NaN,
      cachedAt: 1_700_000_000_000,
    });

    expect(invokeMock).toHaveBeenCalledWith(
      READ_CHAPTERS_COMMAND,
      expect.objectContaining({ trackDuration: null }),
    );
  });

  it("does not let a duration change invalidate the cache", async () => {
    invokeMock.mockResolvedValue([dto()]);
    await load({ trackDuration: 1000 });
    invokeMock.mockReset();

    // The duration is not part of the file's identity: chapters do not move when
    // mpv reports a slightly different length. A refetch here would be a round
    // trip per play for nothing.
    await load({ trackDuration: 1200 });

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("a cache hit SKIPS the invoke entirely", async () => {
    invokeMock.mockResolvedValue([dto()]);
    const first = await load();
    expect(first.status).toBe("chapters");
    invokeMock.mockReset();

    const second = await load();

    // The whole point of the cache: one read per file version, ever.
    expect(invokeMock).not.toHaveBeenCalled();
    expect(second.status).toBe("chapters");
    if (second.status === "chapters") {
      expect(second.chapters.map((chapter) => chapter.title)).toEqual([
        "Intro",
      ]);
    }
  });

  it("a changed fileSize forces a refetch", async () => {
    invokeMock.mockResolvedValue([dto()]);
    await load();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue([
      dto({ title: "Outro", start: 1300, end: 1400 }),
    ]);

    const result = await load({ fileSize: FILE_SIZE + 1 });

    expect(invokeMock).toHaveBeenCalledTimes(1);
    if (result.status === "chapters") {
      expect(result.chapters.map((chapter) => chapter.title)).toEqual([
        "Outro",
      ]);
    }
  });

  it("a changed modifiedTime forces a refetch", async () => {
    invokeMock.mockResolvedValue([dto()]);
    await load();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue([dto({ title: "Recap", end: 20 })]);

    const result = await load({ modifiedTime: "2026-06-06T00:00:00.000Z" });

    expect(invokeMock).toHaveBeenCalledTimes(1);
    if (result.status === "chapters") {
      expect(result.chapters.map((chapter) => chapter.title)).toEqual([
        "Recap",
      ]);
    }
  });

  it("a changed modifiedTime forces a refetch even when the size is identical", async () => {
    // THE gap this key exists for. A media re-encode normally moves the byte
    // count, so `fileSize` alone used to be "good enough" — but an encode that
    // happens to land on the SAME size (a remux that swaps streams, a re-tag)
    // would hit the previous version's row and serve chapter ranges that point
    // at different content. The key already carries `modifiedTime`; this pins
    // that a player-side caller passing it really does invalidate.
    invokeMock.mockResolvedValue([dto()]);
    await load();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue([dto({ title: "Re-encoded", end: 40 })]);

    const result = await load({ modifiedTime: "2026-09-09T00:00:00.000Z" });

    expect(invokeMock).toHaveBeenCalledTimes(1);
    if (result.status === "chapters") {
      expect(result.chapters.map((chapter) => chapter.title)).toEqual([
        "Re-encoded",
      ]);
    }
    // One row per file version is replaced, so the stale row cannot resurface.
    expect(await db.chapters.count()).toBe(1);
  });

  it("HITS with zero invokes when both the size and the modifiedTime are identical", async () => {
    invokeMock.mockResolvedValue([dto()]);
    await load();
    invokeMock.mockReset();

    const result = await load({ fileSize: FILE_SIZE, modifiedTime: MODIFIED });

    // The whole point of caching: the same file VERSION costs no network.
    expect(invokeMock).not.toHaveBeenCalled();
    expect(result.status).toBe("chapters");
  });

  it("still works when the caller knows no modifiedTime (the unknown key)", async () => {
    // An older persisted Track carries no `modifiedTime`, and some listings do
    // not ask Drive for it. The cache collapses every unknown onto ONE key
    // instead of refusing to cache — an imperfect key beats a read per play.
    invokeMock.mockResolvedValue([dto()]);
    await loadChaptersForTrack({
      trackId: TRACK_ID,
      fileSize: FILE_SIZE,
      modifiedTime: undefined,
      containerHint: "mkv",
      locale: "en",
      cachedAt: 1_700_000_000_000,
    });
    invokeMock.mockReset();
    invokeMock.mockResolvedValue([dto({ title: "Should not be asked" })]);

    const second = await loadChaptersForTrack({
      trackId: TRACK_ID,
      fileSize: FILE_SIZE,
      modifiedTime: undefined,
      containerHint: "mkv",
      locale: "en",
      cachedAt: 1_700_000_000_000,
    });

    expect(invokeMock).not.toHaveBeenCalled();
    if (second.status === "chapters") {
      expect(second.chapters[0]?.title).toBe("Intro");
    }
    const rows = await db.chapters.toArray();
    expect(rows[0]?.modifiedTime).toBe("");
  });

  it("caches a 'no chapters' answer and never asks twice", async () => {
    invokeMock.mockRejectedValue("no_chapters");

    const first = await load();
    expect(first.status).toBe("none");

    invokeMock.mockReset();
    const second = await load();

    expect(invokeMock).not.toHaveBeenCalled();
    expect(second.status).toBe("none");
    expect(await db.chapters.count()).toBe(1);
  });

  it("caches an unsupported container as 'none', never as a retry", async () => {
    invokeMock.mockRejectedValue("unsupported_container");

    await load();
    invokeMock.mockReset();
    await load();

    expect(invokeMock).not.toHaveBeenCalled();
    const row = await db.chapters.toArray();
    expect(row[0]?.status).toBe("none");
    expect(row[0]?.chapters).toEqual([]);
  });

  it("does NOT cache a transient failure, so the next play retries", async () => {
    invokeMock.mockRejectedValueOnce("network");
    const first = await load();
    expect(first.status).toBe("retryable");
    expect(await db.chapters.count()).toBe(0);

    invokeMock.mockResolvedValueOnce([dto()]);
    const second = await load();

    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(second.status).toBe("chapters");
  });

  it("does NOT cache an unauthorized failure", async () => {
    invokeMock.mockRejectedValue("unauthorized");

    const result = await load();

    expect(result.status).toBe("retryable");
    expect(await db.chapters.count()).toBe(0);
  });

  it("leaves exactly ONE row per file after a re-encode (no orphan versions)", async () => {
    invokeMock.mockResolvedValue([dto()]);
    await load();
    invokeMock.mockResolvedValue([dto({ title: "Second" })]);
    await load({ fileSize: FILE_SIZE + 1 });
    invokeMock.mockResolvedValue([dto({ title: "Third" })]);
    await load({ fileSize: FILE_SIZE + 2 });

    // A superseded row would be unreachable forever, so it is replaced.
    expect(await db.chapters.count()).toBe(1);
    const row = await db.chapters.toArray();
    expect(row[0]?.fileSize).toBe(FILE_SIZE + 2);
  });

  it("keys per ACCOUNT: another email does not see this account's cache", async () => {
    invokeMock.mockResolvedValue([dto()]);
    await load();
    invokeMock.mockReset();

    setUser("other@example.com");
    invokeMock.mockResolvedValue([dto({ title: "Other user's read" })]);
    const result = await load();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    if (result.status === "chapters") {
      expect(result.chapters[0]?.title).toBe("Other user's read");
    }
  });

  it("refuses the no-account sentinel: no cache write, and the read still works", async () => {
    setUser("default");
    invokeMock.mockResolvedValue([dto()]);

    const result = await load();

    // The row would land in the shared bucket the per-user keys exist to avoid.
    expect(await db.chapters.count()).toBe(0);
    expect(result.status).toBe("chapters");
  });

  it("caches the RAW dtos, so a classifier change re-runs on a hit", async () => {
    invokeMock.mockResolvedValue([dto()]);
    await load();

    const row = await db.chapters.toArray();

    // No `kind`/`score` anywhere: those are recomputed from the titles on every
    // hit, which is what lets a keyword-table improvement reach cached files.
    expect(row[0]?.chapters[0]).toEqual({
      title: "Intro",
      start: 0,
      end: 90,
      duration: 1400,
      titles: [{ title: "Intro", language: "eng" }],
    });
  });

  it("treats a cache row with no usable chapter as a MISS, not as 'none'", async () => {
    // A row written by an older build with a malformed chapter. Returning it as
    // a hit would put `NaN` seconds on the rail; returning "none" would hide the
    // real chapters for this file version.
    await db.chapters.put({
      userEmail: EMAIL,
      trackId: TRACK_ID,
      fileSize: FILE_SIZE,
      modifiedTime: MODIFIED,
      status: "chapters",
      chapters: [
        {
          title: "broken",
          start: Number.NaN,
          end: 10,
          duration: 100,
          titles: [],
        },
      ],
      cachedAt: 1,
    });
    invokeMock.mockResolvedValue([dto()]);

    const result = await load();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    if (result.status === "chapters") {
      expect(result.chapters[0]?.title).toBe("Intro");
    }
  });
});

describe("loadChaptersForTrack — silent failures", () => {
  it("reports 'skipped' (no throw) when the proxy port is unavailable", async () => {
    audioMock.getProxyPort.mockRejectedValue(new Error("no proxy"));

    const result = await load();

    expect(result.status).toBe("skipped");
    expect(invokeMock).not.toHaveBeenCalled();
    // One classified warn, and nothing that could reach the user.
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
    expect(await db.chapters.count()).toBe(0);
  });

  it("reports 'retryable' for an unknown rejection instead of caching it", async () => {
    invokeMock.mockRejectedValue(new Error("socket hang up"));

    const result = await load();

    expect(result).toEqual({ status: "retryable", reason: "unknown-error" });
    expect(await db.chapters.count()).toBe(0);
  });

  it("survives a cache read failure: logs once and reads live", async () => {
    const getSpy = vi
      .spyOn(db.chapters, "get")
      .mockRejectedValueOnce(new Error("indexeddb gone"));
    invokeMock.mockResolvedValue([dto()]);

    const result = await load();

    expect(result.status).toBe("chapters");
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
    getSpy.mockRestore();
  });
});

describe("classifyChapterDtos", () => {
  it("classifies each chapter against the chosen display title", () => {
    const chapters = classifyChapterDtos(
      [
        dto({
          title: "Opening",
          titles: [{ title: "Opening", language: "eng" }],
        }),
      ],
      "en",
    );

    // The title is main-content-adjacent in this fixture, so the assertion is on
    // the shape rather than the verdict: the verdict itself is `classify`'s
    // suite.
    expect(chapters).toHaveLength(1);
    expect(chapters[0]?.title).toBe("Opening");
    expect(chapters[0]).toHaveProperty("kind");
    expect(chapters[0]).toHaveProperty("score");
    expect(chapters[0]).toHaveProperty("reason");
  });

  it("picks the locale variant BEFORE classifying", () => {
    // The Japanese title says "preview"; the English one says "Parte A". A
    // classifier fed the wrong variant would paint main content.
    const chapters = classifyChapterDtos(
      [
        dto({
          title: "Parte A",
          start: 100,
          end: 700,
          titles: [
            { title: "予告", language: "jpn" },
            { title: "Parte A", language: "eng" },
          ],
        }),
      ],
      "en",
    );

    expect(chapters[0]?.title).toBe("Parte A");
    expect(chapters[0]?.kind).toBeNull();
  });

  it("preserves container order", () => {
    const chapters = classifyChapterDtos(
      [
        dto({ title: "A", start: 0, end: 10 }),
        dto({ title: "B", start: 10, end: 20 }),
        dto({ title: "C", start: 20, end: 30 }),
      ],
      "en",
    );

    expect(chapters.map((chapter) => chapter.title)).toEqual(["A", "B", "C"]);
  });

  it("drops nothing: a main-content chapter stays in the list for the tooltip", () => {
    const chapters = classifyChapterDtos(
      [
        dto({
          title: "Parte A",
          titles: [{ title: "Parte A", language: "vi" }],
        }),
      ],
      "vi",
    );

    expect(chapters).toHaveLength(1);
    expect(chapters[0]?.kind).toBeNull();
  });

  it("tolerates a payload without a titles array", () => {
    const withoutTitles = {
      title: "Intro",
      start: 0,
      end: 10,
      duration: 100,
    } as unknown as ChapterDto;

    const chapters = classifyChapterDtos([withoutTitles], "en");

    expect(chapters[0]?.title).toBe("Intro");
  });
});

describe("containerHintFromName", () => {
  it("lowercases the extension", () => {
    expect(containerHintFromName("Movie.MKV", undefined)).toBe("mkv");
  });

  it("prefers originalName over title", () => {
    expect(containerHintFromName("Episode.mp4", "Episode.mkv")).toBe("mp4");
  });

  it("falls back to the title when there is no originalName", () => {
    expect(containerHintFromName(undefined, "Episode.mkv")).toBe("mkv");
  });

  it("returns undefined for a name with no extension", () => {
    expect(containerHintFromName("Episode", undefined)).toBeUndefined();
    expect(containerHintFromName(undefined, undefined)).toBeUndefined();
  });

  it("does not read a dotfile as an extension", () => {
    expect(containerHintFromName(".mkv", undefined)).toBeUndefined();
  });

  it("returns undefined for a trailing dot", () => {
    expect(containerHintFromName("Episode.", undefined)).toBeUndefined();
  });

  it("reads the LAST dot (a dotted name keeps its real extension)", () => {
    expect(containerHintFromName("S01E01.1080p.mkv", undefined)).toBe("mkv");
  });

  it("is exposed for a Track object through containerHintForTrack", () => {
    expect(
      containerHintForTrack({ originalName: "Clip.MP4", title: "Clip" }),
    ).toBe("mp4");
    expect(containerHintForTrack({ title: "Clip" })).toBeUndefined();
  });
});

describe("isFileVerdict", () => {
  it("treats a verdict about the FILE as cacheable", () => {
    for (const code of [
      "no_chapters",
      "unsupported_container",
      "not_matroska",
      "not_mp4",
      "missing_element",
      "malformed",
      "oversized_value",
      "mp4_quicktime_chapters",
    ]) {
      expect(isFileVerdict(code)).toBe(true);
    }
  });

  it("treats a transient failure as retryable", () => {
    for (const code of [
      "unauthorized",
      "http_status",
      "network",
      "timeout",
      "short_read",
    ]) {
      expect(isFileVerdict(code)).toBe(false);
    }
  });

  it("retries an unknown slug rather than caching it as 'no chapters'", () => {
    // A slug from a newer Rust build must not hide real chapters forever.
    expect(isFileVerdict("something_new")).toBe(false);
  });
});
