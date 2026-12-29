// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { DB_NAME } from "../db/dbTestUtils";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import { HHPANDA_CACHE_COVER_COMMAND } from "./hhpandaApi";
import { getHhpandaShow } from "./hhpandaIndex";
import {
  buildHhpandaCoverUrl,
  cacheHhpandaCoversForShows,
  ensureHhpandaCoverCached,
  isHhpandaThumbnailUrl,
} from "./hhpandaCovers";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const ACCOUNT = "me@example.com";
const COVER_URL =
  "https://hhpanda.st/wp-content/uploads/2026/12/Van-Tuong-Chi-Vuong.jpg";
const COVER_PATH =
  "C:\\Users\\me\\AppData\\Roaming\\com.drplay.app\\hhpanda-covers\\van-tuong-chi-vuong.jpg";

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  await db.hhpandaShows.clear();
  await db.hhpandaSync.clear();
});

afterEach(async () => {
  await db.hhpandaShows.clear();
  await db.hhpandaSync.clear();
  await Dexie.delete(DB_NAME).catch(() => undefined);
});

describe("hhpandaCovers helpers", () => {
  it("builds the local cover URL from a Rust coverPath", () => {
    // WebView2 on Windows only reaches the drplay scheme through the
    // http://drplay.localhost workaround origin.
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      configurable: true,
    });
    expect(buildHhpandaCoverUrl(COVER_PATH)).toBe(
      `http://drplay.localhost/hhpanda-cover?path=${encodeURIComponent(COVER_PATH)}`,
    );
    // Other platforms serve the same handler at drplay://localhost/<route>.
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (X11; Linux x86_64)",
      configurable: true,
    });
    expect(buildHhpandaCoverUrl(COVER_PATH)).toBe(
      `drplay://localhost/hhpanda-cover?path=${encodeURIComponent(COVER_PATH)}`,
    );
    expect(buildHhpandaCoverUrl("  ")).toBeNull();
    expect(buildHhpandaCoverUrl("")).toBeNull();
  });

  it("allows only HTTPS hhpanda.st thumbnail URLs", () => {
    expect(isHhpandaThumbnailUrl(COVER_URL)).toBe(true);
    expect(isHhpandaThumbnailUrl("https://www.hhpanda.st/a.jpg")).toBe(true);
    for (const bad of [
      "",
      "http://hhpanda.st/a.jpg",
      "https://evil.example/a.jpg",
      "https://hhpanda.st.evil.example/a.jpg",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(isHhpandaThumbnailUrl(bad)).toBe(false);
    }
  });
});

describe("ensureHhpandaCoverCached", () => {
  it("does nothing while the gate is off or inputs are invalid", async () => {
    await expect(
      ensureHhpandaCoverCached("tien-nghich", COVER_URL),
    ).resolves.toBeNull();
    expect(mockedInvoke).not.toHaveBeenCalled();

    setHhpandaGateEnabled(true);
    for (const [slug, url] of [
      ["", COVER_URL],
      ["../bad", COVER_URL],
      ["tien-nghich", ""],
      ["tien-nghich", "https://evil.example/a.jpg"],
      ["tien-nghich", "http://hhpanda.st/a.jpg"],
    ] as const) {
      await expect(ensureHhpandaCoverCached(slug, url)).resolves.toBeNull();
    }
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("invokes hhpanda_cache_cover once per slug for concurrent callers", async () => {
    setHhpandaGateEnabled(true);
    let resolveInvoke: ((value: string) => void) | undefined;
    mockedInvoke.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveInvoke = resolve;
        }),
    );

    const first = ensureHhpandaCoverCached("tien-nghich", COVER_URL);
    const second = ensureHhpandaCoverCached("tien-nghich", COVER_URL);
    await vi.waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
    });
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_CACHE_COVER_COMMAND, {
      slug: "tien-nghich",
      url: COVER_URL,
    });
    resolveInvoke?.(COVER_PATH);
    await expect(first).resolves.toBe(COVER_PATH);
    await expect(second).resolves.toBe(COVER_PATH);
  });

  it("logs a failure without the URL and returns null", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue(
      "cover_fetch: GET https://hhpanda.st/a.jpg?token=secret failed",
    );
    await expect(
      ensureHhpandaCoverCached("loi-fetch", `${COVER_URL}?token=secret`),
    ).resolves.toBeNull();
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    const logged = mockedCaptureError.mock.calls[0]?.[0];
    expect(logged?.level).toBe("warn");
    expect(logged?.source).toBe("hhpanda");
    expect(logged?.message).toContain("hhpanda-cache-cover-failed");
    expect(logged?.message).not.toContain("secret");
    expect(logged?.message).not.toContain(COVER_URL);
  });

  it("skips a 404 cover silently and never retries it in the same session", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue(
      "cover_not_found [cover_fetch]: GET https://hhpanda.st/missing.jpg HTTP 404",
    );
    await expect(
      ensureHhpandaCoverCached("missing-404", "https://hhpanda.st/missing.jpg"),
    ).resolves.toBeNull();
    await expect(
      ensureHhpandaCoverCached("missing-404", "https://hhpanda.st/missing.jpg"),
    ).resolves.toBeNull();
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("still warns on transient 5xx cover failures", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue(
      "cover_failed [cover_fetch]: GET https://hhpanda.st/busy.jpg HTTP 503",
    );
    await expect(
      ensureHhpandaCoverCached("busy-503", "https://hhpanda.st/busy.jpg"),
    ).resolves.toBeNull();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "hhpanda" }),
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
            resolve(`C:\\covers\\show.jpg`);
          });
        }),
    );

    const tasks = Array.from({ length: total }, (_, index) =>
      ensureHhpandaCoverCached(
        `show-${String(index)}`,
        `https://hhpanda.st/wp-content/uploads/show-${String(index)}.jpg`,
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

describe("cacheHhpandaCoversForShows", () => {
  it("stores coverPath for rows with a thumbnail and skips cached/invalid rows", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue(COVER_PATH);
    await db.hhpandaShows.bulkPut([
      {
        accountId: ACCOUNT,
        slug: "da-co",
        title: "Đã có",
        url: "https://hhpanda.st/da-co",
        thumbnail: COVER_URL,
        coverPath: "C:\\covers\\da-co.jpg",
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        slug: "can-tai",
        title: "Cần tải",
        url: "https://hhpanda.st/can-tai",
        thumbnail: COVER_URL,
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        slug: "khong-anh",
        title: "Không ảnh",
        url: "https://hhpanda.st/khong-anh",
        updatedAt: 1,
      },
    ]);

    await cacheHhpandaCoversForShows(ACCOUNT, [
      {
        slug: "da-co",
        thumbnail: COVER_URL,
        coverPath: "C:\\covers\\da-co.jpg",
      },
      { slug: "can-tai", thumbnail: COVER_URL },
      { slug: "khong-anh" },
    ]);

    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_CACHE_COVER_COMMAND, {
      slug: "can-tai",
      url: COVER_URL,
    });
    expect((await getHhpandaShow(ACCOUNT, "can-tai"))?.coverPath).toBe(
      COVER_PATH,
    );
    expect((await getHhpandaShow(ACCOUNT, "da-co"))?.coverPath).toBe(
      "C:\\covers\\da-co.jpg",
    );
    expect(
      (await getHhpandaShow(ACCOUNT, "khong-anh"))?.coverPath,
    ).toBeUndefined();
  });

  it("isolates one show's failure and does nothing when the gate is off", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockImplementation((_command, args) => {
      const slug = (args as { slug?: string } | undefined)?.slug;
      if (slug === "hong") return Promise.reject(new Error("network down"));
      return Promise.resolve(`C:\\covers\\${String(slug)}.jpg`);
    });
    await db.hhpandaShows.bulkPut([
      {
        accountId: ACCOUNT,
        slug: "hong",
        title: "Hỏng",
        url: "https://hhpanda.st/hong",
        thumbnail: COVER_URL,
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        slug: "ok",
        title: "OK",
        url: "https://hhpanda.st/ok",
        thumbnail: "https://hhpanda.st/wp-content/uploads/ok.jpg",
        updatedAt: 1,
      },
    ]);

    await cacheHhpandaCoversForShows(ACCOUNT, [
      { slug: "hong", thumbnail: COVER_URL },
      { slug: "ok", thumbnail: "https://hhpanda.st/wp-content/uploads/ok.jpg" },
    ]);
    expect((await getHhpandaShow(ACCOUNT, "hong"))?.coverPath).toBeUndefined();
    expect((await getHhpandaShow(ACCOUNT, "ok"))?.coverPath).toBe(
      "C:\\covers\\ok.jpg",
    );

    mockedInvoke.mockClear();
    setHhpandaGateEnabled(false);
    await cacheHhpandaCoversForShows(ACCOUNT, [
      { slug: "moi", thumbnail: COVER_URL },
    ]);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("ignores 404 rows without logging while caching the other shows", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockImplementation((_command, args) => {
      const slug = (args as { slug?: string } | undefined)?.slug;
      if (slug === "mat-anh") {
        return Promise.reject(
          new Error(
            "cover_not_found [cover_fetch]: GET https://hhpanda.st/mat-anh.jpg HTTP 404",
          ),
        );
      }
      return Promise.resolve("C:\\covers\\ok-404.jpg");
    });
    await db.hhpandaShows.bulkPut([
      {
        accountId: ACCOUNT,
        slug: "mat-anh",
        title: "Mất ảnh",
        url: "https://hhpanda.st/mat-anh",
        thumbnail: "https://hhpanda.st/mat-anh.jpg",
        updatedAt: 1,
      },
      {
        accountId: ACCOUNT,
        slug: "ok-404",
        title: "OK",
        url: "https://hhpanda.st/ok-404",
        thumbnail: "https://hhpanda.st/wp-content/uploads/ok-404.jpg",
        updatedAt: 1,
      },
    ]);

    await cacheHhpandaCoversForShows(ACCOUNT, [
      { slug: "mat-anh", thumbnail: "https://hhpanda.st/mat-anh.jpg" },
      {
        slug: "ok-404",
        thumbnail: "https://hhpanda.st/wp-content/uploads/ok-404.jpg",
      },
    ]);
    expect(mockedCaptureError).not.toHaveBeenCalled();
    expect((await getHhpandaShow(ACCOUNT, "mat-anh"))?.coverPath).toBeUndefined();
    expect((await getHhpandaShow(ACCOUNT, "ok-404"))?.coverPath).toBe(
      "C:\\covers\\ok-404.jpg",
    );

    // A later listing snapshot must not invoke the command for the 404 slug again.
    mockedInvoke.mockClear();
    await cacheHhpandaCoversForShows(ACCOUNT, [
      { slug: "mat-anh", thumbnail: "https://hhpanda.st/mat-anh.jpg" },
    ]);
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });
});
