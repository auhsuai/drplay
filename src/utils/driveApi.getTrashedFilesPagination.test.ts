import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DriveFileItem,
} from "./driveApi";
import {
  getTrashedFiles,
} from "./drivePagination";
import { fetchWithAuth } from "./apiClient";
import { makeResponse, makeJsonResponse } from "./driveApi.testUtils";


// Mock the auth-bound transport so we can simulate Drive API responses and
// exercise driveFetch's retry/backoff path without real network calls.
vi.mock("./apiClient", () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock("./errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./errorLog")>()),
  captureError: vi.fn(),
}));

const mockedFetch = vi.mocked(fetchWithAuth);

describe("getTrashedFiles pagination (trash truncation)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  const trashed = (id: string, name: string): DriveFileItem => ({
    id,
    name,
    mimeType: "audio/mpeg",
  });
  const makeTrashed = (count: number, prefix: string): DriveFileItem[] =>
    Array.from({ length: count }, (_, i) =>
      trashed(`${prefix}${String(i)}`, `${prefix}${String(i)}`),
    );

  const captureTrashedUrls = (
    pages: Array<{ files: DriveFileItem[]; nextPageToken?: string }>,
  ): string[] => {
    const urls: string[] = [];
    mockedFetch.mockImplementation((input: RequestInfo | URL) => {
      urls.push(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      const page = pages[urls.length - 1];
      return Promise.resolve(makeJsonResponse(200, page));
    });
    return urls;
  };

  it("aggregates 2 pages (30 + 5) via nextPageToken", async () => {
    const urls = captureTrashedUrls([
      { files: makeTrashed(30, "t"), nextPageToken: "tok2" },
      { files: makeTrashed(5, "u") },
    ]);

    const result = await getTrashedFiles("tok", "trashed=true");

    expect(result).toHaveLength(35);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(urls[1]).toContain("pageToken=tok2");
  });

  it("aggregates 3 pages (30 + 30 + 5) via nextPageToken", async () => {
    const urls = captureTrashedUrls([
      { files: makeTrashed(30, "a"), nextPageToken: "tok2" },
      { files: makeTrashed(30, "b"), nextPageToken: "tok3" },
      { files: makeTrashed(5, "c") },
    ]);

    const result = await getTrashedFiles("tok", "trashed=true");

    expect(result).toHaveLength(65);
    expect(mockedFetch).toHaveBeenCalledTimes(3);
    expect(urls[1]).toContain("pageToken=tok2");
    expect(urls[2]).toContain("pageToken=tok3");
  });

  it("returns a single page when no nextPageToken is present", async () => {
    const urls = captureTrashedUrls([{ files: makeTrashed(3, "z") }]);

    const result = await getTrashedFiles("tok", "trashed=true");

    expect(result).toHaveLength(3);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(urls[0]).not.toContain("pageToken=");
  });

  // Behavior contract: the trash screen sorts folders before files via
  // orderBy=folder,name. A generic paginator defaulting to orderBy=name would
  // silently change the displayed order — the trash path must keep it.
  it("keeps orderBy=folder,name so folders sort before files in the trash screen", async () => {
    const urls = captureTrashedUrls([{ files: makeTrashed(2, "z") }]);

    await getTrashedFiles("tok", "trashed=true");

    expect(urls[0]).toContain("orderBy=folder,name");
  });

  // Behavior contract: the trash screen's "Ngày xóa"/"Dung lượng" columns read
  // size/modifiedTime/trashedTime, so the fields mask must request them.
  // appProperties feeds the exact deletedByDrPlayAt timestamp (soft delete
  // writes it; null clears it — REST reference, File resource:
  // developers.google.com/workspace/drive/api/reference/rest/v3/files).
  // trashedTime is only populated for shared-drive items; My Drive falls back
  // to modifiedTime in TrashItemRow (same reference).
  it("requests size, modifiedTime, trashedTime and appProperties in the fields mask", async () => {
    const urls = captureTrashedUrls([{ files: makeTrashed(1, "m") }]);

    await getTrashedFiles("tok", "trashed=true");

    expect(urls[0]).toContain(
      "fields=nextPageToken,files(id,name,mimeType,size,modifiedTime,trashedTime,appProperties)",
    );
  });

  // Error format is part of the public contract; a 404 must reject with the
  // exact same message the single-loop implementation produced.
  it("throws `Failed to fetch trashed files (status)` on a non-ok response", async () => {
    mockedFetch.mockResolvedValueOnce(makeResponse(404));

    await expect(getTrashedFiles("tok", "trashed=true")).rejects.toThrow(
      "Failed to fetch trashed files (404)",
    );
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  // Variation: a server that keeps issuing nextPageToken forever must stop at
  // MAX_PAGINATION_PAGES instead of looping (same guard as the folder helpers).
  it("stops at the pagination page cap instead of looping forever", async () => {
    const pages = Array.from({ length: 12 }, () => ({
      files: makeTrashed(30, "cap"),
      nextPageToken: "next",
    }));
    captureTrashedUrls(pages);

    const result = await getTrashedFiles("tok", "trashed=true");

    // 10 pages = MAX_PAGINATION_PAGES cap in driveApi.ts; the 11th+ must not fire.
    expect(mockedFetch).toHaveBeenCalledTimes(10);
    expect(result).toHaveLength(300);
  });

  // Variation: caller abort between pages must break cleanly — no extra fetch,
  // no thrown rejection, accumulated pages returned.
  it("breaks cleanly when the caller aborts between pages", async () => {
    const controller = new AbortController();
    mockedFetch.mockImplementation(() => {
      if (!controller.signal.aborted) controller.abort();
      return Promise.resolve(
        makeJsonResponse(200, {
          files: makeTrashed(30, "brk"),
          nextPageToken: "tok2",
        }),
      );
    });

    const result = await getTrashedFiles(
      "tok",
      "trashed=true",
      controller.signal,
    );

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(30);
  });
});
