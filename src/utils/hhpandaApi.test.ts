// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  HHPANDA_CACHE_COVER_COMMAND,
  HHPANDA_FETCH_SHOW_COMMAND,
  HHPANDA_FETCH_SHOW_TIMEOUT_MS,
  HHPANDA_FETCH_UPDATES_COMMAND,
  HHPANDA_LIST_SHOWS_COMMAND,
  HHPANDA_LIST_SHOWS_TIMEOUT_MS,
  HHPANDA_SEARCH_SHOWS_COMMAND,
  HHPANDA_SEARCH_SHOWS_TIMEOUT_MS,
  HhpandaApiError,
  hhpandaCacheCover,
  hhpandaFetchShow,
  hhpandaFetchUpdates,
  hhpandaListShows,
  hhpandaSearchShows,
} from "./hhpandaApi";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("hhpandaApi", () => {
  it("never invokes Tauri commands while the gate is off", async () => {
    await expect(hhpandaListShows()).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    await expect(hhpandaFetchShow("tien-nghich")).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("lists shows through hhpanda_list_shows and normalizes valid entries", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([
      {
        slug: "tien-nghich",
        title: "Tiên Nghịch",
        url: "https://hhpanda.st/tien-nghich",
        postId: 17625,
        modified: "2026-10-04T17:09:34",
      },
      { slug: "bad/slug", title: "bad", url: "x" },
    ]);
    const items = await hhpandaListShows();
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_LIST_SHOWS_COMMAND);
    expect(items).toEqual([
      {
        slug: "tien-nghich",
        title: "Tiên Nghịch",
        url: "https://hhpanda.st/tien-nghich",
        postId: 17625,
        modified: "2026-10-04T17:09:34",
      },
    ]);
  });

  it("fetches a show through hhpanda_fetch_show with camelCase args", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({
      slug: "tien-nghich",
      title: "Tiên Nghịch",
      url: "https://hhpanda.st/tien-nghich",
      postId: "59",
      episodes: [
        {
          postId: "59",
          ep: "tap-173",
          sv: 1,
          href: "https://hhpanda.st/watch-tien-nghich/tap-173-sv1.html",
          label: "Tập 173",
        },
        { postId: "59", ep: "tap-173", sv: 9, href: "x" },
      ],
    });
    const detail = await hhpandaFetchShow("tien-nghich");
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_FETCH_SHOW_COMMAND, {
      slugOrUrl: "tien-nghich",
    });
    expect(detail.slug).toBe("tien-nghich");
    expect(detail.episodes).toHaveLength(1);
    expect(detail.episodes[0]).toMatchObject({ sv: 1, ep: "tap-173" });
  });

  it("classifies malformed responses as parse errors and logs", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({ not: "an array" });
    await expect(hhpandaListShows()).rejects.toMatchObject({ kind: "parse" });
    const calls = mockedCaptureError.mock.calls;
    const lastLog = calls[calls.length - 1]?.[0];
    expect(lastLog?.level).toBe("warn");
    expect(lastLog?.source).toBe("hhpanda");
    expect(lastLog?.message).toContain("parse");
  });

  it("classifies command failures and logs without input/secret", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue("list_failed [list_shows]: page=1 HTTP 500");
    const error = await hhpandaListShows().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(HhpandaApiError);
    expect((error as HhpandaApiError).kind).toBe("command");
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "hhpanda",
        message: "hhpanda-list-shows-failed:command",
      }),
    );
  });

  it("times out when the command never settles", async () => {
    setHhpandaGateEnabled(true);
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));
    const listPromise = hhpandaListShows().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(HHPANDA_LIST_SHOWS_TIMEOUT_MS);
    const listError = await listPromise;
    expect((listError as HhpandaApiError).kind).toBe("timeout");

    const showPromise = hhpandaFetchShow("tien-nghich").catch(
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(HHPANDA_FETCH_SHOW_TIMEOUT_MS);
    const showError = await showPromise;
    expect((showError as HhpandaApiError).kind).toBe("timeout");
  });

  it("search rejects gate_disabled without invoking when the gate is off", async () => {
    await expect(hhpandaSearchShows("tien nghich")).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("search trims the query, invokes hhpanda_search_shows and keeps server order", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue([
      { slug: "b-show", title: "B Show", url: "https://hhpanda.st/b-show" },
      {
        slug: "a-show",
        title: "A Show",
        url: "https://hhpanda.st/a-show",
        postId: 12,
        thumbnail: "https://img/a.jpg",
        enName: "A",
        modified: "2026-01-01T00:00:00",
      },
      { slug: "b-show", title: "Duplicate", url: "https://hhpanda.st/dup" },
      { slug: "bad/slug", title: "Bad", url: "x" },
    ]);
    const items = await hhpandaSearchShows("  tien nghich  ");
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_SEARCH_SHOWS_COMMAND, {
      query: "tien nghich",
    });
    expect(items.map((item) => item.slug)).toEqual(["b-show", "a-show"]);
    expect(items[1]).toMatchObject({
      title: "A Show",
      postId: 12,
      thumbnail: "https://img/a.jpg",
      enName: "A",
    });
  });

  it("search returns [] for a blank query without invoking", async () => {
    setHhpandaGateEnabled(true);
    const items = await hhpandaSearchShows("   ");
    expect(items).toEqual([]);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("search classifies malformed results as parse errors and command failures with log", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValueOnce({ not: "an array" });
    await expect(hhpandaSearchShows("tien")).rejects.toMatchObject({
      kind: "parse",
    });
    mockedInvoke.mockRejectedValueOnce("search_failed: HTTP 500");
    const error = await hhpandaSearchShows("tien").catch((err: unknown) => err);
    expect((error as HhpandaApiError).kind).toBe("command");
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "hhpanda",
        message: "hhpanda-search-shows-failed:command",
      }),
    );
  });

  it("fetches incremental updates with the trimmed cursor and normalizes the page", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({
      shows: [
        {
          slug: "tien-nghich",
          title: "Tiên Nghịch",
          url: "https://hhpanda.st/tien-nghich",
          postId: 59,
          modified: "2026-12-28T11:18:42",
        },
        { slug: "bad/slug", title: "Bad", url: "x" },
      ],
      latestModified: "2026-12-28T11:18:42",
    });
    const page = await hhpandaFetchUpdates(" 2026-12-27T00:00:00 ");
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_FETCH_UPDATES_COMMAND, {
      modifiedAfter: "2026-12-27T00:00:00",
    });
    expect(page.shows.map((item) => item.slug)).toEqual(["tien-nghich"]);
    expect(page.shows[0]?.modified).toBe("2026-12-28T11:18:42");
    expect(page.latestModified).toBe("2026-12-28T11:18:42");

    mockedInvoke.mockResolvedValueOnce({ shows: [] });
    const blank = await hhpandaFetchUpdates("   ");
    expect(mockedInvoke).toHaveBeenLastCalledWith(
      HHPANDA_FETCH_UPDATES_COMMAND,
      { modifiedAfter: null },
    );
    expect(blank).toEqual({ shows: [] });
  });

  it("rejects gate-disabled and malformed update pages", async () => {
    await expect(hhpandaFetchUpdates(null)).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();

    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({ shows: "nope" });
    await expect(hhpandaFetchUpdates(null)).rejects.toMatchObject({
      kind: "parse",
    });
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "hhpanda",
        message: "hhpanda-fetch-updates-failed:parse",
      }),
    );
  });

  it("search times out after HHPANDA_SEARCH_SHOWS_TIMEOUT_MS", async () => {
    setHhpandaGateEnabled(true);
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));
    const promise = hhpandaSearchShows("tien").catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(HHPANDA_SEARCH_SHOWS_TIMEOUT_MS - 1);
    let settled = false;
    void promise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await promise;
    expect((error as HhpandaApiError).kind).toBe("timeout");
  });

  it("caches covers through hhpanda_cache_cover behind the gate", async () => {
    const url = "https://hhpanda.st/wp-content/uploads/x.jpg";
    await expect(hhpandaCacheCover("tien-nghich", url)).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();

    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue("C:\\covers\\tien-nghich.jpg");
    await expect(hhpandaCacheCover("tien-nghich", url)).resolves.toBe(
      "C:\\covers\\tien-nghich.jpg",
    );
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_CACHE_COVER_COMMAND, {
      slug: "tien-nghich",
      url,
    });

    mockedInvoke.mockResolvedValue("   ");
    await expect(hhpandaCacheCover("tien-nghich", url)).rejects.toMatchObject({
      kind: "parse",
    });
    expect(mockedCaptureError).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: "hhpanda",
        message: "hhpanda-cache-cover-failed:parse",
      }),
    );
  });

  it("classifies cover_not_found without logging a warning", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValue(
      "cover_not_found [cover_fetch]: GET https://hhpanda.st/missing.jpg HTTP 404",
    );
    await expect(
      hhpandaCacheCover("missing", "https://hhpanda.st/missing.jpg"),
    ).rejects.toMatchObject({ kind: "cover_not_found" });
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("normalizes the thumbnail returned by hhpanda_fetch_show", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({
      slug: "tien-nghich",
      title: "Tiên Nghịch",
      url: "https://hhpanda.st/tien-nghich",
      thumbnail: "https://hhpanda.st/wp-content/uploads/x.jpg",
      episodes: [],
    });
    const detail = await hhpandaFetchShow("tien-nghich");
    expect(detail.thumbnail).toBe(
      "https://hhpanda.st/wp-content/uploads/x.jpg",
    );
  });
});
