import { beforeEach, describe, expect, it, vi } from "vitest";
import { DRIVE_RESOURCE_KEYS_HEADER, type DriveFolderItem } from "./driveApi";
import { searchFolders, listFolderChildren } from "./drivePagination";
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

describe("searchFolders / listFolderChildren pagination (Bug 1c)", () => {
  beforeEach(() => {
    // Clear stale implementations left by the abort/timeout suites — their
    // default mockRejectedValue would otherwise leak into these tests.
    mockedFetch.mockReset();
  });

  const folder = (id: string, name: string): DriveFolderItem => ({
    id,
    name,
    mimeType: "application/vnd.google-apps.folder",
  });
  const makeFiles = (count: number, prefix: string): DriveFolderItem[] =>
    Array.from({ length: count }, (_, i) =>
      folder(`${prefix}${String(i)}`, `${prefix}${String(i)}`),
    );

  const captureUrls = (
    pages: Array<{ files: DriveFolderItem[]; nextPageToken?: string }>,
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

  it("searchFolders aggregates 2 pages (30 + 5) via nextPageToken", async () => {
    const urls = captureUrls([
      { files: makeFiles(30, "s"), nextPageToken: "tok2" },
      { files: makeFiles(5, "x") },
    ]);

    const result = await searchFolders("tok", "name contains 'foo'");

    expect(result).toHaveLength(35);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(urls[1]).toContain("pageToken=tok2");
  });

  it("listFolderChildren aggregates 3 pages (30 + 30 + 5) via nextPageToken", async () => {
    const urls = captureUrls([
      { files: makeFiles(30, "a"), nextPageToken: "tok2" },
      { files: makeFiles(30, "b"), nextPageToken: "tok3" },
      { files: makeFiles(5, "c") },
    ]);

    const result = await listFolderChildren("tok", "folderId");

    expect(result).toHaveLength(65);
    expect(mockedFetch).toHaveBeenCalledTimes(3);
    expect(urls[1]).toContain("pageToken=tok2");
    expect(urls[2]).toContain("pageToken=tok3");
  });

  it("listFolderChildren sends X-Goog-Drive-Resource-Keys for a shared folder resourceKey", async () => {
    captureUrls([{ files: [] }]);

    await listFolderChildren("tok", "shared-folder", undefined, "rk-1");

    const options = mockedFetch.mock.calls[0]?.[1] as
      { headers?: Record<string, string> } | undefined;
    expect(options?.headers?.[DRIVE_RESOURCE_KEYS_HEADER]).toBe(
      "shared-folder/rk-1",
    );
  });

  it("listFolderChildren omits the resource-key header when no resourceKey is given", async () => {
    captureUrls([{ files: [] }]);

    await listFolderChildren("tok", "personal-folder");

    const options = mockedFetch.mock.calls[0]?.[1] as
      { headers?: Record<string, string> } | undefined;
    expect(options?.headers?.[DRIVE_RESOURCE_KEYS_HEADER]).toBeUndefined();
  });

  it("searchFolders returns a single page when no nextPageToken is present", async () => {
    const urls = captureUrls([{ files: makeFiles(3, "z") }]);

    const result = await searchFolders("tok", "name contains 'foo'");

    expect(result).toHaveLength(3);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(urls[0]).not.toContain("pageToken=");
  });

  // Behavior contract for the generic paginator: the folder path must keep
  // orderBy=name and pageSize bound exactly as before the deduplication.
  it("searchFolders keeps orderBy=name and pageSize in the request URL", async () => {
    const urls = captureUrls([{ files: makeFiles(2, "z") }]);

    await searchFolders("tok", "name contains 'foo'");

    expect(urls[0]).toContain("orderBy=name");
    expect(urls[0]).toContain("pageSize=1000");
  });

  // Error format is part of the public contract (callers surface it in the UI);
  // a 404 (non-retryable) must reject with the exact label + status.
  it("searchFolders throws `Failed to search folders (status)` on a non-ok response", async () => {
    mockedFetch.mockResolvedValueOnce(makeResponse(404));

    await expect(searchFolders("tok", "name contains 'foo'")).rejects.toThrow(
      "Failed to search folders (404)",
    );
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  // Variation: a server that keeps handing out nextPageToken forever must not
  // turn the loop into an infinite fetch — it stops at MAX_PAGINATION_PAGES.
  it("searchFolders stops at the pagination page cap instead of looping forever", async () => {
    const pages = Array.from({ length: 12 }, () => ({
      files: makeFiles(30, "cap"),
      nextPageToken: "next",
    }));
    captureUrls(pages);

    const result = await searchFolders("tok", "name contains 'foo'");

    // 10 pages = MAX_PAGINATION_PAGES cap in driveApi.ts; the 11th+ must not fire.
    expect(mockedFetch).toHaveBeenCalledTimes(10);
    expect(result).toHaveLength(300);
  });

  // Variation: caller abort between pages must break cleanly — no extra fetch,
  // no thrown rejection, accumulated pages returned.
  it("searchFolders breaks cleanly when the caller aborts between pages", async () => {
    const controller = new AbortController();
    mockedFetch.mockImplementation(() => {
      if (!controller.signal.aborted) controller.abort();
      return Promise.resolve(
        makeJsonResponse(200, {
          files: makeFiles(30, "brk"),
          nextPageToken: "tok2",
        }),
      );
    });

    const result = await searchFolders(
      "tok",
      "name contains 'foo'",
      controller.signal,
    );

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(30);
  });
});
