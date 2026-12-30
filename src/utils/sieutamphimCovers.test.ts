// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { DB_NAME } from "../db/dbTestUtils";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import { STP_CACHE_COVER_COMMAND } from "./sieutamphimApi";
import { getStpShow } from "./sieutamphimIndex";
import {
  cacheStpCoversForShows,
  ensureStpCoverCached,
  stpCoverUrl,
} from "./sieutamphimCovers";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const ACCOUNT = "me@example.com";
const SHOW_ID = "vs2_1234567890abcdef12345678";
const COVER_PATH =
  "C:\\Users\\me\\AppData\\Roaming\\com.drplay.app\\stp-covers\\vs2_1234567890abcdef12345678.webp";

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
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      configurable: true,
    });
    expect(stpCoverUrl(COVER_PATH)).toBe(
      `http://drplay.localhost/v2-cover?path=${encodeURIComponent(COVER_PATH)}`,
    );
    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (X11; Linux x86_64)",
      configurable: true,
    });
    expect(stpCoverUrl(COVER_PATH)).toBe(
      `drplay://localhost/v2-cover?path=${encodeURIComponent(COVER_PATH)}`,
    );
    expect(stpCoverUrl("  ")).toBeNull();
    expect(stpCoverUrl("")).toBeNull();
  });
});

describe("ensureStpCoverCached", () => {
  it("does nothing while the gate is off or the ID is not opaque", async () => {
    await expect(ensureStpCoverCached(SHOW_ID)).resolves.toBeNull();
    expect(mockedInvoke).not.toHaveBeenCalled();

    setHhpandaGateEnabled(true);
    for (const bad of ["", "../bad", "bad/slug", "https://example.invalid/a.webp"]) {
      await expect(ensureStpCoverCached(bad)).resolves.toBeNull();
    }
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("invokes video_source_2_cache_cover once per ID with only {id}", async () => {
    setHhpandaGateEnabled(true);
    let resolveInvoke: ((value: string) => void) | undefined;
    mockedInvoke.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveInvoke = resolve;
        }),
    );

    const first = ensureStpCoverCached(SHOW_ID);
    const second = ensureStpCoverCached(SHOW_ID);
    await vi.waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
    });
    expect(mockedInvoke).toHaveBeenCalledWith(STP_CACHE_COVER_COMMAND, {
      id: SHOW_ID,
    });
    resolveInvoke?.(COVER_PATH);
    await expect(first).resolves.toBe(COVER_PATH);
    await expect(second).resolves.toBe(COVER_PATH);
  });

  it("remembers a permanent 404 miss and does not retry this session", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue("cover_not_found [fetch]: missing");
    const missingId = "vs2_aaaaaaaaaaaaaaaaaaaaaaaa";
    await expect(ensureStpCoverCached(missingId)).resolves.toBeNull();
    await expect(ensureStpCoverCached(missingId)).resolves.toBeNull();
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
  });

  it("swallows other command failures without throwing", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue("network_error");
    await expect(
      ensureStpCoverCached("vs2_bbbbbbbbbbbbbbbbbbbbbbbb"),
    ).resolves.toBeNull();
  });
});

describe("cacheStpCoversForShows", () => {
  it("fills missing local coverPath for rows that have a cover", async () => {
    setHhpandaGateEnabled(true);
    await db.stpShows.put({
      accountId: ACCOUNT,
      slug: SHOW_ID,
      title: "Show",
      hasCover: true,
      updatedAt: 1,
    });
    mockedInvoke.mockResolvedValue(COVER_PATH);

    await cacheStpCoversForShows(ACCOUNT, [
      { slug: SHOW_ID, hasCover: true },
    ]);

    expect(mockedInvoke).toHaveBeenCalledWith(STP_CACHE_COVER_COMMAND, {
      id: SHOW_ID,
    });
    expect((await getStpShow(ACCOUNT, SHOW_ID))?.coverPath).toBe(COVER_PATH);
  });

  it("skips rows without cover or with an existing coverPath", async () => {
    setHhpandaGateEnabled(true);
    await cacheStpCoversForShows(ACCOUNT, [
      { slug: SHOW_ID, hasCover: false },
      { slug: SHOW_ID, hasCover: true, coverPath: COVER_PATH },
    ]);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});
