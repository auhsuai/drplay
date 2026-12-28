// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  sieutamphimFetchShow,
  sieutamphimFetchUpdates,
  sieutamphimGetBaseUrl,
  sieutamphimListShows,
  StpApiError,
  STP_FETCH_SHOW_COMMAND,
  STP_FETCH_UPDATES_COMMAND,
  STP_GET_BASE_URL_COMMAND,
  STP_LIST_SHOWS_COMMAND,
  STP_LIST_SHOWS_TIMEOUT_MS,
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

describe("sieutamphimApi gate guard", () => {
  it("never invokes any command while the shared gate is off", async () => {
    await expect(sieutamphimListShows()).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    await expect(sieutamphimFetchShow("slug")).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    await expect(sieutamphimGetBaseUrl()).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});

describe("sieutamphimApi normalization", () => {
  beforeEach(() => {
    setHhpandaGateEnabled(true);
  });

  it("normalizes show summaries and drops malformed/duplicate rows", async () => {
    mockedInvoke.mockResolvedValue([
      {
        slug: "show-a",
        title: "Show A",
        url: "/xem-phim/show-a/",
        poster: "/posters/show-a.webp",
        lastmod: "2026-12-01",
      },
      { slug: "show-a", title: "Duplicate", url: "/xem-phim/show-a/" },
      { slug: "bad/slug", title: "Bad", url: "/x" },
      { slug: "show-b" },
    ]);
    const list = await sieutamphimListShows();
    expect(mockedInvoke).toHaveBeenCalledWith(STP_LIST_SHOWS_COMMAND, {
      baseOverride: null,
    });
    expect(list).toEqual([
      {
        slug: "show-a",
        title: "Show A",
        url: "/xem-phim/show-a/",
        poster: "/posters/show-a.webp",
        lastmod: "2026-12-01",
      },
    ]);
  });

  it("normalizes fetch updates pages and passes the cursor", async () => {
    mockedInvoke.mockResolvedValueOnce({
      shows: [
        {
          slug: "show-a",
          title: "Show A",
          url: "/xem-phim/show-a/",
          lastmod: "2026-12-28T11:18:42+00:00",
        },
        { slug: "show-a", title: "Duplicate", url: "/xem-phim/show-a/" },
        { slug: "bad/slug", title: "Bad", url: "/x" },
      ],
      latestModified: "2026-12-28T11:18:42+00:00",
    });
    const page = await sieutamphimFetchUpdates("2026-12-27T00:00:00+00:00");
    expect(mockedInvoke).toHaveBeenCalledWith(STP_FETCH_UPDATES_COMMAND, {
      modifiedAfter: "2026-12-27T00:00:00+00:00",
      baseOverride: null,
    });
    expect(page).toEqual({
      shows: [
        {
          slug: "show-a",
          title: "Show A",
          url: "/xem-phim/show-a/",
          lastmod: "2026-12-28T11:18:42+00:00",
        },
      ],
      latestModified: "2026-12-28T11:18:42+00:00",
    });

    mockedInvoke.mockResolvedValueOnce({ shows: [] });
    await expect(sieutamphimFetchUpdates(null)).resolves.toEqual({ shows: [] });
    expect(mockedInvoke).toHaveBeenLastCalledWith(STP_FETCH_UPDATES_COMMAND, {
      modifiedAfter: null,
      baseOverride: null,
    });

    mockedInvoke.mockResolvedValueOnce({ nope: true });
    await expect(sieutamphimFetchUpdates(null)).rejects.toMatchObject({
      kind: "parse",
    });
  });

  it("normalizes show details and episode servers/flags", async () => {
    mockedInvoke.mockResolvedValue({
      slug: "show-a",
      title: "Show A",
      url: "/xem-phim/show-a/",
      poster: "/posters/show-a.webp",
      episodes: [
        {
          ep: "1",
          label: "Tập 1",
          servers: ["hx", "kp"],
          hasHx: true,
          hasKp: true,
        },
        { ep: "bad/ep", servers: [], hasHx: false, hasKp: false },
        { ep: "2", servers: ["hx"], hasHx: true, hasKp: false },
      ],
    });
    const detail = await sieutamphimFetchShow("show-a", "https://base.test");
    expect(mockedInvoke).toHaveBeenCalledWith(STP_FETCH_SHOW_COMMAND, {
      slugOrUrl: "show-a",
      baseOverride: "https://base.test",
    });
    expect(detail.slug).toBe("show-a");
    expect(detail.episodes).toEqual([
      {
        ep: "1",
        label: "Tập 1",
        servers: ["hx", "kp"],
        hasHx: true,
        hasKp: true,
      },
      { ep: "2", servers: ["hx"], hasHx: true, hasKp: false },
    ]);
  });

  it("normalizes get base url and rejects empty replies as parse errors", async () => {
    mockedInvoke.mockResolvedValueOnce("https://www.sieutamphim.tech");
    await expect(sieutamphimGetBaseUrl()).resolves.toBe(
      "https://www.sieutamphim.tech",
    );
    expect(mockedInvoke).toHaveBeenCalledWith(STP_GET_BASE_URL_COMMAND, {
      baseOverride: null,
    });

    mockedInvoke.mockResolvedValueOnce("   ");
    await expect(sieutamphimGetBaseUrl()).rejects.toMatchObject({
      kind: "parse",
    });
  });

  it("classifies malformed payloads and command failures without logging secrets", async () => {
    mockedInvoke.mockResolvedValueOnce({ nope: true });
    await expect(sieutamphimFetchShow("slug")).rejects.toMatchObject({
      kind: "parse",
    });
    mockedInvoke.mockRejectedValueOnce("network_error for secret-url");
    let error: unknown;
    try {
      await sieutamphimFetchShow("slug");
    } catch (e: unknown) {
      error = e;
    }
    expect(error).toBeInstanceOf(StpApiError);
    expect(error instanceof StpApiError ? error.kind : null).toBe("command");
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("stp-fetch-show-failed:command");
    expect(logged).not.toContain("secret-url");
  });

  it("times out slow commands with timeout kind", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockReturnValue(new Promise(() => undefined));
    const pending = sieutamphimListShows();
    const assertion = expect(pending).rejects.toMatchObject({
      kind: "timeout",
    });
    await vi.advanceTimersByTimeAsync(STP_LIST_SHOWS_TIMEOUT_MS);
    await assertion;
  });
});
