import { beforeEach, describe, expect, it, vi } from "vitest";
import { PAGINATION_PAGE_SIZE } from "./driveConstants";
import { DRIVE_FILES_URL } from "./driveFiles";
import { FOLDER_MIME } from "./driveTypes";
import {
  DRIVE_LOOKUP_FIELDS,
  buildDriveChildQuery,
  listDriveChildEntries,
} from "./uploadDriveLookup";

const driveFetchMock = vi.hoisted(() => vi.fn());

vi.mock("./driveHttp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./driveHttp")>()),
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
  if (call === undefined) {
    throw new Error(`expected driveFetch call ${String(index)}`);
  }
  return new URL(String(call[0]));
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "file-1",
    name: "song.mp3",
    mimeType: "audio/mpeg",
    size: "1024",
    md5Checksum: "abc123",
    modifiedTime: "2025-01-01T00:00:00Z",
    ...overrides,
  };
}

beforeEach(() => {
  driveFetchMock.mockReset();
});

describe("buildDriveChildQuery", () => {
  it("filters by direct parent and excludes trashed entries", () => {
    expect(buildDriveChildQuery("folder-1")).toBe(
      "'folder-1' in parents and trashed=false",
    );
  });

  it("escapes backslash before apostrophe in parent, name and mime values", () => {
    const query = buildDriveChildQuery("pa'rent\\id", {
      name: "quinn's paper\\essay.txt",
      folderOnly: true,
    });

    expect(query).toBe(
      `'pa\\'rent\\\\id' in parents and trashed=false and name='quinn\\'s paper\\\\essay.txt' and mimeType='${FOLDER_MIME}'`,
    );
  });

  it("adds a folder-only clause when requested", () => {
    expect(buildDriveChildQuery("folder-1", { folderOnly: true })).toBe(
      `'folder-1' in parents and trashed=false and mimeType='${FOLDER_MIME}'`,
    );
  });
});

describe("listDriveChildEntries", () => {
  it("sends the full query, fields mask, shared-drive flags and auth header", async () => {
    driveFetchMock.mockResolvedValue(jsonResponse({ files: [row()] }));

    await listDriveChildEntries("token-secret", "folder-1");

    expect(driveFetchMock).toHaveBeenCalledTimes(1);
    const url = callUrl(0);
    expect(url.origin + url.pathname).toBe(DRIVE_FILES_URL);
    expect(url.searchParams.get("q")).toBe(
      "'folder-1' in parents and trashed=false",
    );
    expect(url.searchParams.get("fields")).toBe(DRIVE_LOOKUP_FIELDS);
    expect(url.searchParams.get("fields")).toBe(
      "nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime)",
    );
    expect(url.searchParams.get("pageSize")).toBe(String(PAGINATION_PAGE_SIZE));
    expect(url.searchParams.get("corpora")).toBe("allDrives");
    expect(url.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(url.searchParams.get("pageToken")).toBeNull();
    expect(driveFetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: "Bearer token-secret" },
    });
  });

  it("follows nextPageToken until the last page", async () => {
    driveFetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          files: [row({ id: "f1", name: "a.mp3" })],
          nextPageToken: "tok-2",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          files: [row({ id: "f2", name: "b.mp3" })],
          nextPageToken: "tok-3",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ files: [row({ id: "f3", name: "c.mp3" })] }),
      );

    const entries = await listDriveChildEntries("token-1", "folder-1");

    expect(entries.map((e) => e.id)).toEqual(["f1", "f2", "f3"]);
    expect(driveFetchMock).toHaveBeenCalledTimes(3);
    expect(callUrl(0).searchParams.get("pageToken")).toBeNull();
    expect(callUrl(1).searchParams.get("pageToken")).toBe("tok-2");
    expect(callUrl(2).searchParams.get("pageToken")).toBe("tok-3");
  });

  it("normalizes entries: size becomes a number or undefined when absent/invalid", async () => {
    driveFetchMock.mockResolvedValue(
      jsonResponse({
        files: [
          row({ id: "with-size", size: "2048" }),
          row({ id: "no-size", size: undefined }),
          row({ id: "bad-size", size: "abc" }),
          {
            id: "minimal",
            name: "min",
            mimeType: FOLDER_MIME,
          },
        ],
      }),
    );

    const entries = await listDriveChildEntries("token-1", "folder-1");

    expect(entries).toEqual([
      {
        id: "with-size",
        name: "song.mp3",
        mimeType: "audio/mpeg",
        size: 2048,
        md5Checksum: "abc123",
        modifiedTime: "2025-01-01T00:00:00Z",
      },
      {
        id: "no-size",
        name: "song.mp3",
        mimeType: "audio/mpeg",
        md5Checksum: "abc123",
        modifiedTime: "2025-01-01T00:00:00Z",
      },
      {
        id: "bad-size",
        name: "song.mp3",
        mimeType: "audio/mpeg",
        md5Checksum: "abc123",
        modifiedTime: "2025-01-01T00:00:00Z",
      },
      {
        id: "minimal",
        name: "min",
        mimeType: FOLDER_MIME,
      },
    ]);
    expect(entries[0]?.size).toBe(2048);
    expect("size" in (entries[1] ?? {})).toBe(false);
    expect("md5Checksum" in (entries[3] ?? {})).toBe(false);
  });

  it("supports exact-name and folder-only lookup options", async () => {
    driveFetchMock.mockResolvedValue(jsonResponse({ files: [] }));

    await listDriveChildEntries("token-1", "folder-1", {
      name: "Album's 2024",
      folderOnly: true,
    });

    expect(callUrl(0).searchParams.get("q")).toBe(
      `'folder-1' in parents and trashed=false and name='Album\\'s 2024' and mimeType='${FOLDER_MIME}'`,
    );
  });

  it("forwards the abort signal to driveFetch", async () => {
    driveFetchMock.mockResolvedValue(jsonResponse({ files: [] }));
    const controller = new AbortController();

    await listDriveChildEntries("token-1", "folder-1", {
      signal: controller.signal,
    });

    expect(driveFetchMock.mock.calls[0]?.[1]).toMatchObject({
      signal: controller.signal,
    });
  });

  it("treats an omitted files array as an empty result", async () => {
    driveFetchMock.mockResolvedValue(jsonResponse({}));

    await expect(listDriveChildEntries("t", "p")).resolves.toEqual([]);
  });

  it("throws a status-tagged error with context on non-OK HTTP responses", async () => {
    driveFetchMock.mockResolvedValue(jsonResponse({ error: {} }, 403));

    await expect(
      listDriveChildEntries("token-secret", "folder-1"),
    ).rejects.toThrow("Failed to list drive children (403)");
  });

  it("classifies a non-JSON body as a malformed response", async () => {
    driveFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: () => Promise.reject(new SyntaxError("Unexpected token")),
    });

    await expect(listDriveChildEntries("t", "p")).rejects.toThrow(
      "Failed to list drive children (malformed response)",
    );
  });

  it("throws context-rich errors for invalid body shapes and malformed items", async () => {
    driveFetchMock.mockResolvedValueOnce(jsonResponse({ files: "nope" }));
    await expect(listDriveChildEntries("t", "p")).rejects.toThrow(
      "Failed to list drive children (invalid response)",
    );

    driveFetchMock.mockResolvedValueOnce(
      jsonResponse({ files: [{ id: "missing-name", mimeType: "audio/mpeg" }] }),
    );
    await expect(listDriveChildEntries("t", "p")).rejects.toThrow(
      "Failed to list drive children (invalid item)",
    );
  });

  it("wraps network failures with context and never leaks the token", async () => {
    driveFetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    let caught: unknown;
    try {
      await listDriveChildEntries("token-secret", "folder-1");
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(
      "Failed to list drive children",
    );
    expect((caught as Error).message).not.toContain("token-secret");
  });

  it("propagates a caller abort rejection untouched", async () => {
    const abortError = new DOMException("aborted", "AbortError");
    driveFetchMock.mockRejectedValue(abortError);
    const controller = new AbortController();
    controller.abort();

    await expect(
      listDriveChildEntries("t", "p", { signal: controller.signal }),
    ).rejects.toBe(abortError);
  });
});
