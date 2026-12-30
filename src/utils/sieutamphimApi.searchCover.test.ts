// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  sieutamphimCacheCover,
  sieutamphimSearchShows,
  StpApiError,
  STP_CACHE_COVER_COMMAND,
  STP_CACHE_COVER_TIMEOUT_MS,
  STP_SEARCH_SHOWS_COMMAND,
  STP_SEARCH_SHOWS_TIMEOUT_MS,
} from "./sieutamphimApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const SHOW_ID = "vs2_1234567890abcdef12345678";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(false);
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe("sieutamphimApi search/cache-cover gate guard", () => {
  it("never invokes search or cover while the shared gate is off", async () => {
    await expect(sieutamphimSearchShows("conan")).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    await expect(sieutamphimCacheCover(SHOW_ID)).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});

describe("sieutamphimSearchShows", () => {
  beforeEach(() => {
    setHhpandaGateEnabled(true);
  });

  it("returns [] for a blank query without invoking", async () => {
    await expect(sieutamphimSearchShows("   ")).resolves.toEqual([]);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("trims the query and normalizes opaque-ID summaries", async () => {
    mockedInvoke.mockResolvedValue([
      { id: SHOW_ID, title: "Conan", hasCover: true },
      { id: SHOW_ID, title: "Duplicate" },
      { id: "bad/slug", title: "Bad" },
      { id: "vs2_short" },
    ]);
    const items = await sieutamphimSearchShows("  conan  ");
    expect(mockedInvoke).toHaveBeenCalledWith(STP_SEARCH_SHOWS_COMMAND, {
      query: "conan",
    });
    expect(STP_SEARCH_SHOWS_COMMAND).toBe("video_source_2_search_shows");
    expect(STP_SEARCH_SHOWS_TIMEOUT_MS).toBe(65_000);
    expect(items).toEqual([
      { slug: SHOW_ID, title: "Conan", hasCover: true },
    ]);
  });

  it("classifies command errors and logs without the query content", async () => {
    mockedInvoke.mockRejectedValue(
      "search_failed [search]: live search failed for secret-token",
    );
    await expect(sieutamphimSearchShows("secret-token")).rejects.toBeInstanceOf(
      StpApiError,
    );
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "video-source-2",
      message: "video-source-2-search-shows-failed:command",
    });
  });

  it("rejects with timeout kind when the command hangs", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));
    const promise = sieutamphimSearchShows("conan");
    const assertion = expect(promise).rejects.toMatchObject({ kind: "timeout" });
    await vi.advanceTimersByTimeAsync(STP_SEARCH_SHOWS_TIMEOUT_MS);
    await assertion;
  });
});

describe("sieutamphimCacheCover", () => {
  beforeEach(() => {
    setHhpandaGateEnabled(true);
  });

  it("invokes the cover command with the opaque ID only", async () => {
    mockedInvoke.mockResolvedValue("C:\\stp-covers\\vs2_123.webp");
    await expect(sieutamphimCacheCover(SHOW_ID)).resolves.toBe(
      "C:\\stp-covers\\vs2_123.webp",
    );
    expect(mockedInvoke).toHaveBeenCalledWith(STP_CACHE_COVER_COMMAND, {
      id: SHOW_ID,
    });
    expect(STP_CACHE_COVER_COMMAND).toBe("video_source_2_cache_cover");
  });

  it("rejects an empty path as a parse error and logs the kind only", async () => {
    mockedInvoke.mockResolvedValue("   ");
    await expect(sieutamphimCacheCover(SHOW_ID)).rejects.toMatchObject({
      kind: "parse",
    });
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "video-source-2",
      message: "video-source-2-cache-cover-failed:parse",
    });
  });

  it("rejects with timeout kind when the command hangs", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));
    const promise = sieutamphimCacheCover(SHOW_ID);
    const assertion = expect(promise).rejects.toMatchObject({ kind: "timeout" });
    await vi.advanceTimersByTimeAsync(STP_CACHE_COVER_TIMEOUT_MS);
    await assertion;
  });

  it("classifies cover_not_found without logging a warning", async () => {
    mockedInvoke.mockRejectedValue(
      "cover_not_found [cover_fetch]: GET https://example.invalid/missing.webp HTTP 404",
    );
    await expect(sieutamphimCacheCover(SHOW_ID)).rejects.toMatchObject({
      kind: "cover_not_found",
    });
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });
});
