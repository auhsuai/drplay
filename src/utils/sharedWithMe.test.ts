import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./apiClient", () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

import { fetchWithAuth } from "./apiClient";
import { captureError } from "./errorLog";
import { FOLDER_MIME } from "./driveApi";
import {
  SHARED_WITH_ME_FIELDS,
  SHARED_WITH_ME_PAGE_SIZE,
  SHARED_WITH_ME_QUERY,
  SharedWithMeError,
  listSharedWithMeFolders,
} from "./sharedWithMe";

const mockedFetch = vi.mocked(fetchWithAuth);
const mockedCaptureError = vi.mocked(captureError);
const TOKEN = "secret-token-value";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function rateLimitResponse(
  reason: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ error: { errors: [{ reason }] } }), {
    status: 403,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function calledUrl(index: number): URL {
  const raw = mockedFetch.mock.calls[index]?.[0];
  const href =
    typeof raw === "string"
      ? raw
      : raw instanceof URL
        ? raw.href
        : (raw?.url ?? "");
  return new URL(href);
}

describe("listSharedWithMeFolders", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedCaptureError.mockReset();
  });

  it("lists shared folders with the exact query, fields and Drive parameters", async () => {
    mockedFetch.mockResolvedValueOnce(
      jsonResponse({
        files: [
          {
            id: "folder-1",
            name: "Shared Music",
            mimeType: FOLDER_MIME,
            resourceKey: "rk-1",
            capabilities: {
              canDownload: true,
              canEdit: false,
              canAddChildren: false,
              canDelete: false,
            },
          },
        ],
      }),
    );

    const result = await listSharedWithMeFolders(TOKEN);

    expect(result).toEqual([
      {
        id: "folder-1",
        name: "Shared Music",
        resourceKey: "rk-1",
        capabilities: {
          canDownload: true,
          canEdit: false,
          canAddChildren: false,
          canDelete: false,
        },
      },
    ]);
    const url = calledUrl(0);
    expect(url.origin + url.pathname).toBe(
      "https://www.googleapis.com/drive/v3/files",
    );
    expect(url.searchParams.get("q")).toBe(
      "sharedWithMe = true and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
    );
    expect(url.searchParams.get("q")).toBe(SHARED_WITH_ME_QUERY);
    expect(url.searchParams.get("fields")).toBe(
      "nextPageToken,files(id,name,mimeType,resourceKey,capabilities(canDownload,canEdit,canAddChildren,canDelete))",
    );
    expect(url.searchParams.get("fields")).toBe(SHARED_WITH_ME_FIELDS);
    expect(url.searchParams.get("spaces")).toBe("drive");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(url.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(url.searchParams.get("pageSize")).toBe(
      String(SHARED_WITH_ME_PAGE_SIZE),
    );
    expect(SHARED_WITH_ME_PAGE_SIZE).toBeLessThanOrEqual(1000);
    expect(url.searchParams.get("pageToken")).toBeNull();
    expect(mockedFetch.mock.calls[0]?.[1]?.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
    });
  });

  it("concatenates all nextPageToken pages in order", async () => {
    mockedFetch
      .mockResolvedValueOnce(
        jsonResponse({
          files: [
            { id: "a", name: "A" },
            { id: "b", name: "B", resourceKey: "rk-b" },
          ],
          nextPageToken: "page-2",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          files: [{ id: "c", name: "C" }],
          nextPageToken: "page-3",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          files: [{ id: "d", name: "D" }],
        }),
      );

    const result = await listSharedWithMeFolders(TOKEN);

    expect(result.map((folder) => folder.id)).toEqual(["a", "b", "c", "d"]);
    expect(result[1]).toEqual({ id: "b", name: "B", resourceKey: "rk-b" });
    expect(mockedFetch).toHaveBeenCalledTimes(3);
    expect(calledUrl(1).searchParams.get("pageToken")).toBe("page-2");
    expect(calledUrl(2).searchParams.get("pageToken")).toBe("page-3");
  });

  it("throws a classified unauthenticated error on 401 without leaking the token", async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({ error: {} }, 401));

    await expect(listSharedWithMeFolders(TOKEN)).rejects.toMatchObject({
      name: "SharedWithMeError",
      code: "unauthenticated",
    });
    expect(mockedCaptureError).toHaveBeenCalled();
    const logged = JSON.stringify(mockedCaptureError.mock.calls[0]?.[0]);
    expect(logged).not.toContain(TOKEN);
  });

  it("distinguishes permission 403 from rate-limit 403 and retries the latter", async () => {
    mockedFetch.mockResolvedValueOnce(
      rateLimitResponse("insufficientFilePermissions"),
    );
    await expect(listSharedWithMeFolders(TOKEN)).rejects.toMatchObject({
      code: "permission",
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue(
      rateLimitResponse("rateLimitExceeded", { "Retry-After": "0" }),
    );
    await expect(listSharedWithMeFolders(TOKEN)).rejects.toMatchObject({
      code: "network",
    });
    expect(mockedFetch).toHaveBeenCalledTimes(5);
  });

  it("propagates network failures as a classified network error", async () => {
    vi.useFakeTimers();
    try {
      mockedFetch.mockRejectedValue(new TypeError("Failed to fetch"));
      const pending = listSharedWithMeFolders(TOKEN);
      const assertion = expect(pending).rejects.toMatchObject({
        code: "network",
      });
      await vi.advanceTimersByTimeAsync(64_000);
      await assertion;
      expect(mockedCaptureError).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws instead of silently returning [] on malformed responses", async () => {
    mockedFetch.mockResolvedValueOnce(jsonResponse({}));
    await expect(listSharedWithMeFolders(TOKEN)).rejects.toBeInstanceOf(
      SharedWithMeError,
    );
  });

  it("detects a repeated nextPageToken and throws instead of looping", async () => {
    mockedFetch.mockResolvedValue(
      jsonResponse({
        files: [{ id: "a", name: "A" }],
        nextPageToken: "loop-token",
      }),
    );

    await expect(listSharedWithMeFolders(TOKEN)).rejects.toMatchObject({
      code: "unknown",
    });
    expect(mockedFetch).toHaveBeenCalledTimes(2);
  });

  it("rejects without a token before any request", async () => {
    await expect(listSharedWithMeFolders("")).rejects.toMatchObject({
      code: "unauthenticated",
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});
