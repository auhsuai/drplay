import { beforeEach, describe, expect, it, vi } from "vitest";
import { DRIVE_FILES_URL } from "./driveFiles";
import { FOLDER_MIME } from "./driveTypes";
import { getFolderVideoQuery } from "./audioQuery";
import { listFolderVideoFiles } from "./drivePagination";
import type { DriveFileItem } from "./driveTypes";

const driveFetchMock = vi.hoisted(() => vi.fn());

vi.mock("./driveApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./driveApi")>()),
  driveFetch: driveFetchMock,
}));

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function callUrl(index: number): URL {
  const call = driveFetchMock.mock.calls[index];
  if (call === undefined)
    throw new Error(`expected driveFetch call ${String(index)}`);
  return new URL(String(call[0]));
}

function video(
  id: string,
  name: string,
  overrides: Partial<DriveFileItem> = {},
): DriveFileItem {
  return {
    id,
    name,
    mimeType: "video/x-matroska",
    size: "1024",
    modifiedTime: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  driveFetchMock.mockReset();
});

describe("listFolderVideoFiles", () => {
  it("requests the VIDEO-ONLY query with the fields the cache key needs", async () => {
    driveFetchMock.mockResolvedValue(
      jsonResponse({ files: [video("f1", "a.mkv")] }),
    );

    await listFolderVideoFiles("token-1", "folder-1");

    const url = callUrl(0);
    expect(url.origin + url.pathname).toBe(DRIVE_FILES_URL);
    expect(url.searchParams.get("q")).toBe(getFolderVideoQuery("folder-1"));
    // Audio must not appear: the scan would pay for rows it then has to drop.
    expect(url.searchParams.get("q")).not.toContain(".mp3");
    // size + modifiedTime ARE the cache key; without them every file would look
    // version-less and a re-encode could never invalidate its own row.
    expect(url.searchParams.get("fields")).toBe(
      "nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,md5Checksum)",
    );
    expect(url.searchParams.get("orderBy")).toBe("name");
    expect(driveFetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: "Bearer token-1" },
    });
  });

  it("drops folder rows, which the query legitimately matches", async () => {
    // getFolderVideoQuery includes FOLDER_MIME, so a subfolder row can come back
    // even though the scan only ever wants files.
    driveFetchMock.mockResolvedValue(
      jsonResponse({
        files: [
          video("f1", "a.mkv"),
          video("d1", "Season 2", { mimeType: FOLDER_MIME }),
        ],
      }),
    );

    const result = await listFolderVideoFiles("token-1", "folder-1");

    expect(result.map((file) => file.id)).toEqual(["f1"]);
  });

  it("aggregates every page via nextPageToken", async () => {
    driveFetchMock
      .mockResolvedValueOnce(
        jsonResponse({ files: [video("f1", "a.mkv")], nextPageToken: "tok-2" }),
      )
      .mockResolvedValueOnce(jsonResponse({ files: [video("f2", "b.mp4")] }));

    const result = await listFolderVideoFiles("token-1", "folder-1");

    expect(result.map((file) => file.id)).toEqual(["f1", "f2"]);
    expect(callUrl(1).searchParams.get("pageToken")).toBe("tok-2");
  });

  it("forwards the abort signal to driveFetch", async () => {
    driveFetchMock.mockResolvedValue(jsonResponse({ files: [] }));
    const controller = new AbortController();

    await listFolderVideoFiles("tok", "folder-1", controller.signal);

    expect(driveFetchMock.mock.calls[0]?.[1]).toMatchObject({
      signal: controller.signal,
    });
  });

  it("throws a status-tagged error on a non-OK response", async () => {
    driveFetchMock.mockResolvedValue(jsonResponse({}, 403));

    await expect(listFolderVideoFiles("tok", "folder-1")).rejects.toThrow(
      "Failed to list folder video files (403)",
    );
  });
});
