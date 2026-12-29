// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { DB_NAME } from "../db/dbTestUtils";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  STP_CACHE_COVER_COMMAND,
  STP_CACHE_COVER_TIMEOUT_MS,
} from "./sieutamphimApi";
import { getStpShow } from "./sieutamphimIndex";
import {
  cacheStpCoversForShows,
  ensureStpCoverCached,
  isStpPosterPath,
  stpCoverUrl,
} from "./sieutamphimCovers";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const ACCOUNT = "me@example.com";
const POSTER =
  "/wp-content/themes/sieutamphim/assets/posters/7-vien-ngoc-rong-htv3-long-tieng.webp?v=1791109116";
const COVER_PATH =
  "C:\\Users\\me\\AppData\\Roaming\\com.drplay.app\\stp-covers\\7-vien-ngoc-rong-htv3-long-tieng.webp";

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  await db.stpShows.clear();
  await db.stpSync.clear();
});

afterEach(async () => {
  await db.stpShows.clear();
  await db.stpSync.clear();
  await Dexie.delete(DB_NAME).catch(() => undefined);
});

describe("sieutamphimCovers helpers", () => {
  it("builds the local cover URL from a Rust coverPath", () => {
    // WebView2 on Windows only reaches the drplay scheme through the
    // http://drplay.localhost workaround origin.
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      configurable: true,
    });
    expect(stpCoverUrl(COVER_PATH)).toBe(
      `http://drplay.localhost/stp-cover?path=${encodeURIComponent(COVER_PATH)}`,
    );
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (X11; Linux x86_64)",
      configurable: true,
    });
    expect(stpCoverUrl(COVER_PATH)).toBe(
      `drplay://localhost/stp-cover?path=${encodeURIComponent(COVER_PATH)}`,
    );
    expect(stpCoverUrl("  ")).toBeNull();
    expect(stpCoverUrl("")).toBeNull();
  });

  it("accepts only site-relative paths or clean http(s) URLs", () => {
    expect(isStpPosterPath(POSTER)).toBe(true);
    expect(isStpPosterPath("/posters/a.webp")).toBe(true);
    expect(
      isStpPosterPath("https://www.sieutamphim.tech/poster/a.webp"),
    ).toBe(true);
    for (const bad of [
      "",
      "   ",
      "//evil.example/a.webp",
      "posters/a.webp",
      "javascript:alert(1)",
      "file:///c:/a.webp",
      "/wp-content/../secret.webp",
      "/wp-content//a.webp",
      "/a b.webp",
      "/a\\b.webp",
      "https://user:pass@www.sieutamphim.tech/a.webp",
      "not a url",
    ]) {
      expect(isStpPosterPath(bad), bad).toBe(false);
    }
  });
});

describe("ensureStpCoverCached", () => {
  it("does nothing while the gate is off or inputs are invalid", async () => {
    await expect(ensureStpCoverCached("show-a", POSTER)).resolves.toBeNull();
    expect(mockedInvoke).not.toHaveBeenCalled();

    setHhpandaGateEnabled(true);
    for (const [slug, poster] of [
      ["", POSTER],
      ["../bad", POSTER],
      ["show-a", ""],
      ["show-a", "/wp-content/../secret.webp"],
      ["show-a", "javascript:alert(1)"],
    ] as const) {
      await expect(ensureStpCoverCached(slug, poster)).resolves.toBeNull();
    }
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("invokes sieutamphim_cache_cover once per slug for concurrent callers", async () => {
    setHhpandaGateEnabled(true);
    let resolveInvoke: ((value: string) => void) | undefined;
    mockedInvoke.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveInvoke = resolve;
        }),
    );

    const first = ensureStpCoverCached("show-a", POSTER);
    const second = ensureStpCoverCached("show-a", POSTER);
    await vi.waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
    });
    expect(mockedInvoke).toHaveBeenCalledWith(STP_CACHE_COVER_COMMAND, {
      slug: "show-a",
      poster: POSTER,
      baseOverride: null,
    });
    expect(STP_CACHE_COVER_COMMAND).toBe("sieutamphim_cache_cover");
    expect(STP_CACHE_COVER_TIMEOUT_MS).toBe(30_000);
    resolveInvoke?.(COVER_PATH);
    await expect(first).resolves.toBe(COVER_PATH);
    await expect(second).resolves.toBe(COVER_PATH);
  });

  it("logs a failure without the poster URL or query and returns null", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue(
      "cover_fetch: GET https://www.sieutamphim.tech/poster.webp?token=secret failed",
    );
    await expect(
      ensureStpCoverCached("show-loi", `${POSTER}&token=secret`),
    ).resolves.toBeNull();
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    const logged = mockedCaptureError.mock.calls[0]?.[0];
    expect(logged?.level).toBe("warn");
    expect(logged?.source).toBe("sieutamphim");
    expect(logged?.message).toContain("stp-cache-cover-failed");
    expect(logged?.message).not.toContain("secret");
    expect(logged?.message).not.toContain("posters");
  });

  it("skips a 404 poster silently and never retries it in the same session", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue(
      "cover_not_found [cover_fetch]: GET https://www.sieutamphim.tech/poster-404.webp HTTP 404",
    );
    await expect(
      ensureStpCoverCached("missing-404", "/posters/missing-404.webp"),
    ).resolves.toBeNull();
    await expect(
      ensureStpCoverCached("missing-404", "/posters/missing-404.webp"),
    ).resolves.toBeNull();
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("still warns on transient 5xx poster failures", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue(
      "cover_failed [cover_fetch]: GET https://www.sieutamphim.tech/poster-busy.webp HTTP 503",
    );
    await expect(
      ensureStpCoverCached("busy-503", "/posters/busy-503.webp"),
    ).resolves.toBeNull();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "sieutamphim" }),
    );
  });

  it("limits concurrent cover downloads to four", async () => {
    setHhpandaGateEnabled(true);
    const total = 9;
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    mockedInvoke.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          resolvers.push(() => {
            active -= 1;
            resolve("C:\\covers\\show.webp");
          });
        }),
    );

    const tasks = Array.from({ length: total }, (_, index) =>
      ensureStpCoverCached(
        `show-${String(index)}`,
        `/wp-content/themes/sieutamphim/assets/posters/show-${String(index)}.webp`,
      ),
    );
    await vi.waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(4);
    });
    expect(peak).toBe(4);
    for (let i = 0; i < total; i += 1) {
      await vi.waitFor(() => {
        expect(resolvers.length).toBeGreaterThan(0);
      });
      resolvers.shift()?.();
      await vi.waitFor(() => {
        expect(mockedInvoke.mock.calls.length).toBeGreaterThanOrEqual(
          Math.min(i + 5, total),
        );
      });
    }
    await Promise.all(tasks);
    expect(peak).toBe(4);
    expect(active).toBe(0);
  });
});

describe("cacheStpCoversForShows", () => {
  it("stores coverPath for existing rows with a poster and skips cached/invalid rows", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue(COVER_PATH);
    await db.stpShows.bulkPut([
      {
        accountId: ACCOUNT,
        slug: "da-co",
        title: "Đã có",
        url: "/xem-phim/da-co/",
        poster: POSTER,
        coverPath: "C:\\covers\\da-co.webp",
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        slug: "can-tai",
        title: "Cần tải",
        url: "/xem-phim/can-tai/",
        poster: POSTER,
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        slug: "khong-anh",
        title: "Không ảnh",
        url: "/xem-phim/khong-anh/",
        updatedAt: 1,
      },
    ]);

    await cacheStpCoversForShows(ACCOUNT, [
      { slug: "da-co", poster: POSTER, coverPath: "C:\\covers\\da-co.webp" },
      { slug: "can-tai", poster: POSTER },
      { slug: "khong-anh" },
    ]);

    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke).toHaveBeenCalledWith(STP_CACHE_COVER_COMMAND, {
      slug: "can-tai",
      poster: POSTER,
      baseOverride: null,
    });
    expect((await getStpShow(ACCOUNT, "can-tai"))?.coverPath).toBe(COVER_PATH);
    expect((await getStpShow(ACCOUNT, "da-co"))?.coverPath).toBe(
      "C:\\covers\\da-co.webp",
    );
    expect((await getStpShow(ACCOUNT, "khong-anh"))?.coverPath).toBeUndefined();
  });

  it("updates only existing rows and never creates a new show row", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue(COVER_PATH);
    await cacheStpCoversForShows(ACCOUNT, [
      { slug: "khong-co-row", poster: POSTER },
    ]);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(await getStpShow(ACCOUNT, "khong-co-row")).toBeNull();
  });

  it("isolates one show's failure and does nothing when the gate is off", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockImplementation((_command, args) => {
      const slug = (args as { slug?: string } | undefined)?.slug;
      if (slug === "hong") return Promise.reject(new Error("network down"));
      return Promise.resolve(`C:\\covers\\${String(slug)}.webp`);
    });
    await db.stpShows.bulkPut([
      {
        accountId: ACCOUNT,
        slug: "hong",
        title: "Hỏng",
        url: "/xem-phim/hong/",
        poster: POSTER,
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        slug: "ok",
        title: "OK",
        url: "/xem-phim/ok/",
        poster: "/wp-content/themes/sieutamphim/assets/posters/ok.webp",
        updatedAt: 1,
      },
    ]);

    await cacheStpCoversForShows(ACCOUNT, [
      { slug: "hong", poster: POSTER },
      {
        slug: "ok",
        poster: "/wp-content/themes/sieutamphim/assets/posters/ok.webp",
      },
    ]);
    expect((await getStpShow(ACCOUNT, "hong"))?.coverPath).toBeUndefined();
    expect((await getStpShow(ACCOUNT, "ok"))?.coverPath).toBe(
      "C:\\covers\\ok.webp",
    );

    mockedInvoke.mockClear();
    setHhpandaGateEnabled(false);
    await cacheStpCoversForShows(ACCOUNT, [
      { slug: "moi", poster: POSTER },
    ]);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("ignores 404 posters without logging while caching the other shows", async () => {
    setHhpandaGateEnabled(true);
    const okPoster = "/wp-content/themes/sieutamphim/assets/posters/ok-404.webp";
    mockedInvoke.mockImplementation((_command, args) => {
      const slug = (args as { slug?: string } | undefined)?.slug;
      if (slug === "mat-anh") {
        return Promise.reject(
          new Error(
            "cover_not_found [cover_fetch]: GET https://www.sieutamphim.tech/mat-anh.webp HTTP 404",
          ),
        );
      }
      return Promise.resolve("C:\\covers\\ok-404.webp");
    });
    await db.stpShows.bulkPut([
      {
        accountId: ACCOUNT,
        slug: "mat-anh",
        title: "Mất ảnh",
        url: "/xem-phim/mat-anh/",
        poster: "/posters/mat-anh.webp",
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        slug: "ok-404",
        title: "OK",
        url: "/xem-phim/ok-404/",
        poster: okPoster,
        updatedAt: 1,
      },
    ]);

    await cacheStpCoversForShows(ACCOUNT, [
      { slug: "mat-anh", poster: "/posters/mat-anh.webp" },
      { slug: "ok-404", poster: okPoster },
    ]);
    expect(mockedCaptureError).not.toHaveBeenCalled();
    expect((await getStpShow(ACCOUNT, "mat-anh"))?.coverPath).toBeUndefined();
    expect((await getStpShow(ACCOUNT, "ok-404"))?.coverPath).toBe(
      "C:\\covers\\ok-404.webp",
    );

    mockedInvoke.mockClear();
    await cacheStpCoversForShows(ACCOUNT, [
      { slug: "mat-anh", poster: "/posters/mat-anh.webp" },
    ]);
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });
});
