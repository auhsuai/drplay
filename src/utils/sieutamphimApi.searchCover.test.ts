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
    await expect(
      sieutamphimCacheCover("show-a", "/poster.webp"),
    ).rejects.toMatchObject({ kind: "gate_disabled" });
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

  it("trims the query, sends baseOverride null and normalizes summaries", async () => {
    mockedInvoke.mockResolvedValue([
      {
        slug: "conan",
        title: "Conan",
        url: "/xem-phim/conan/",
        poster: "/posters/conan.webp",
      },
      { slug: "conan", title: "Duplicate" },
      { slug: "bad/slug", title: "Bad" },
      { slug: "no-title" },
    ]);
    const items = await sieutamphimSearchShows("  conan  ");
    expect(mockedInvoke).toHaveBeenCalledWith(STP_SEARCH_SHOWS_COMMAND, {
      query: "conan",
      baseOverride: null,
    });
    expect(STP_SEARCH_SHOWS_COMMAND).toBe("sieutamphim_search_shows");
    expect(STP_SEARCH_SHOWS_TIMEOUT_MS).toBe(65_000);
    expect(items).toEqual([
      {
        slug: "conan",
        title: "Conan",
        url: "/xem-phim/conan/",
        poster: "/posters/conan.webp",
      },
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
      source: "sieutamphim",
      message: "stp-search-shows-failed:command",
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

  it("invokes the cover command with slug, poster and baseOverride null", async () => {
    mockedInvoke.mockResolvedValue("C:\\stp-covers\\conan.webp");
    await expect(
      sieutamphimCacheCover("conan", "/posters/conan.webp?v=1"),
    ).resolves.toBe("C:\\stp-covers\\conan.webp");
    expect(mockedInvoke).toHaveBeenCalledWith(STP_CACHE_COVER_COMMAND, {
      slug: "conan",
      poster: "/posters/conan.webp?v=1",
      baseOverride: null,
    });
    expect(STP_CACHE_COVER_COMMAND).toBe("sieutamphim_cache_cover");
  });

  it("rejects an empty path as a parse error and logs the kind only", async () => {
    mockedInvoke.mockResolvedValue("   ");
    await expect(
      sieutamphimCacheCover("conan", "/posters/conan.webp?token=secret"),
    ).rejects.toMatchObject({ kind: "parse" });
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "sieutamphim",
      message: "stp-cache-cover-failed:parse",
    });
  });

  it("rejects with timeout kind when the command hangs", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));
    const promise = sieutamphimCacheCover("conan", "/posters/conan.webp");
    const assertion = expect(promise).rejects.toMatchObject({ kind: "timeout" });
    await vi.advanceTimersByTimeAsync(STP_CACHE_COVER_TIMEOUT_MS);
    await assertion;
  });

  it("classifies cover_not_found without logging a warning", async () => {
    mockedInvoke.mockRejectedValue(
      "cover_not_found [cover_fetch]: GET https://www.sieutamphim.tech/missing.webp HTTP 404",
    );
    await expect(
      sieutamphimCacheCover("missing", "/posters/missing.webp"),
    ).rejects.toMatchObject({ kind: "cover_not_found" });
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });
});
