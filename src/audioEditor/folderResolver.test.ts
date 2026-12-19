import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchWithAuthMock =
  vi.fn<(url: string, options?: RequestInit) => Promise<Response>>();
const captureErrorMock = vi.fn().mockResolvedValue(undefined);

vi.mock("../utils/apiClient", () => ({
  fetchWithAuth: (url: string, options?: RequestInit) =>
    fetchWithAuthMock(url, options),
}));
vi.mock("../utils/errorLog", () => ({
  captureError: (...args: unknown[]) =>
    captureErrorMock(...args) as Promise<void>,
}));

import { FOLDER_MIME } from "../utils/driveApi";
import { FolderResolveError } from "./folderInput";
import { resolveFolderInput } from "./folderResolver";

const TOKEN = "secret-token-value";
const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function listFolderResponse(
  id: string,
  name: string,
  parents: string[] = [],
  extra: { resourceKey?: string; capabilities?: Record<string, boolean> } = {},
): Response {
  return jsonResponse({
    files: [
      {
        id,
        name,
        mimeType: FOLDER_MIME,
        parents,
        ...(extra.resourceKey !== undefined
          ? { resourceKey: extra.resourceKey }
          : {}),
        ...(extra.capabilities !== undefined
          ? { capabilities: extra.capabilities }
          : {}),
      },
    ],
  });
}

function getFolderResponse(
  id: string,
  name: string,
  options: {
    mimeType?: string;
    parents?: string[];
    trashed?: boolean;
    resourceKey?: string;
    capabilities?: Record<string, boolean>;
  } = {},
): Response {
  return jsonResponse({
    id,
    name,
    mimeType: options.mimeType ?? FOLDER_MIME,
    parents: options.parents ?? [],
    trashed: options.trashed ?? false,
    ...(options.resourceKey !== undefined
      ? { resourceKey: options.resourceKey }
      : {}),
    ...(options.capabilities !== undefined
      ? { capabilities: options.capabilities }
      : {}),
  });
}

function calledUrl(callIndex: number): URL {
  const raw = fetchWithAuthMock.mock.calls[callIndex]?.[0];
  return new URL(raw ?? "");
}

describe("resolveFolderInput", () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    captureErrorMock.mockClear();
  });

  it("resolves a path level by level from root with the required Drive query parameters", async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(listFolderResponse("series-id", "Series"))
      .mockResolvedValueOnce(listFolderResponse("dub-id", "dub", ["series-id"]))
      .mockResolvedValueOnce(listFolderResponse("ok-id", "ok", ["dub-id"]));

    const result = await resolveFolderInput("  /Series/dub/ok/ ", TOKEN);

    expect(result).toEqual({
      kind: "path",
      id: "ok-id",
      name: "ok",
      path: ["Series", "dub", "ok"],
    });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(3);

    const first = calledUrl(0);
    expect(first.origin + first.pathname).toBe(
      "https://www.googleapis.com/drive/v3/files",
    );
    expect(first.searchParams.get("q")).toBe(
      `name = 'Series' and 'root' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
    );
    expect(first.searchParams.get("fields")).toBe(
      "files(id,name,mimeType,parents,resourceKey,capabilities(canDownload,canEdit,canAddChildren,canDelete))",
    );
    expect(first.searchParams.get("spaces")).toBe("drive");
    expect(first.searchParams.get("supportsAllDrives")).toBe("true");
    expect(first.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(calledUrl(1).searchParams.get("q")).toContain(
      "'series-id' in parents",
    );
    expect(calledUrl(2).searchParams.get("q")).toContain("'dub-id' in parents");

    const options = fetchWithAuthMock.mock.calls[0]?.[1];
    expect(options?.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it("escapes single quotes and backslashes in path segment names", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      listFolderResponse("special-id", "O'Brien\\raw"),
    );

    const result = await resolveFolderInput("O'Brien\\raw", TOKEN);
    expect(result.id).toBe("special-id");
    const q = calledUrl(0).searchParams.get("q") ?? "";
    expect(q).toBe(
      `name = 'O\\'Brien\\\\raw' and 'root' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
    );
  });

  it("reports ambiguous duplicate names at the same level", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      jsonResponse({
        files: [
          { id: "a", name: "Series", mimeType: FOLDER_MIME },
          { id: "b", name: "Series", mimeType: FOLDER_MIME },
        ],
      }),
    );
    await expect(resolveFolderInput("Series", TOKEN)).rejects.toMatchObject({
      code: "ambiguous",
    });
  });

  it("reports a missing path", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ files: [] }));
    await expect(
      resolveFolderInput("Missing/folder", TOKEN),
    ).rejects.toMatchObject({
      code: "pathNotFound",
    });
  });

  it("normalizes returned names to NFC and ignores names that do not match", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      jsonResponse({
        files: [
          {
            id: "wrong-id",
            name: "Something else",
            mimeType: FOLDER_MIME,
          },
          {
            id: "nfc-id",
            name: "Se\u0301ries",
            mimeType: FOLDER_MIME,
          },
        ],
      }),
    );
    const result = await resolveFolderInput("Se\u0301ries", TOKEN);
    expect(result).toEqual({
      kind: "path",
      id: "nfc-id",
      name: "Séries",
      path: ["Séries"],
    });
  });

  it("validates a folder id with files.get and walks parents to build the path", async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(getFolderResponse(ID, "ok", { parents: ["p-id"] }))
      .mockResolvedValueOnce(
        getFolderResponse("p-id", "dub", { parents: ["g-id"] }),
      )
      .mockResolvedValueOnce(
        getFolderResponse("g-id", "Series", { parents: ["root"] }),
      );

    const result = await resolveFolderInput(`drive_${ID}`, TOKEN);
    expect(result).toEqual({
      kind: "id",
      id: ID,
      name: "ok",
      path: ["Series", "dub", "ok"],
    });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(3);
    const first = calledUrl(0);
    expect(first.pathname).toBe(`/drive/v3/files/${ID}`);
    expect(first.searchParams.get("fields")).toBe(
      "id,name,mimeType,parents,trashed,resourceKey,capabilities(canDownload,canEdit,canAddChildren,canDelete)",
    );
    expect(first.searchParams.get("supportsAllDrives")).toBe("true");
    const parentCall = calledUrl(1);
    expect(parentCall.searchParams.get("fields")).toBe("id,name,parents");
    const options = fetchWithAuthMock.mock.calls[0]?.[1];
    expect(options?.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it("extracts the id from a Drive link and resolves the folder", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(getFolderResponse(ID, "ok"));
    const result = await resolveFolderInput(
      `https://drive.google.com/drive/folders/${ID}?usp=sharing`,
      TOKEN,
    );
    expect(result).toEqual({
      kind: "id",
      id: ID,
      name: "ok",
      path: ["ok"],
    });
    expect(calledUrl(0).pathname).toContain(`/files/${ID}`);
  });

  it("maps 404, non-folder and trashed errors", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      jsonResponse({ error: { message: "not found" } }, 404),
    );
    await expect(resolveFolderInput(ID, TOKEN)).rejects.toMatchObject({
      code: "idNotFound",
    });

    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValueOnce(
      getFolderResponse(ID, "song.mp3", { mimeType: "audio/mpeg" }),
    );
    await expect(resolveFolderInput(ID, TOKEN)).rejects.toMatchObject({
      code: "notFolder",
    });

    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValueOnce(
      getFolderResponse(ID, "ok", { trashed: true }),
    );
    await expect(resolveFolderInput(ID, TOKEN)).rejects.toMatchObject({
      code: "trashed",
    });
  });

  it("stops on parent cycles and caps parent walks at 20 levels", async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(getFolderResponse("a", "A", { parents: ["b"] }))
      .mockResolvedValueOnce(getFolderResponse("b", "B", { parents: ["a"] }));
    await expect(resolveFolderInput(ID, TOKEN)).resolves.toMatchObject({
      path: ["B", "A"],
    });

    fetchWithAuthMock.mockReset();
    for (let index = 0; index < 30; index++) {
      fetchWithAuthMock.mockResolvedValueOnce(
        getFolderResponse(`f${String(index)}`, `Level${String(index)}`, {
          parents: index < 29 ? [`f${String(index + 1)}`] : ["root"],
        }),
      );
    }
    const deep = await resolveFolderInput(ID, TOKEN);
    expect(deep.path).toHaveLength(20);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(20);
  });

  it("reports network/quota errors without concluding the folder is missing", async () => {
    fetchWithAuthMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(resolveFolderInput("Series/dub", TOKEN)).rejects.toMatchObject(
      {
        code: "network",
      },
    );
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    expect(captureErrorMock).toHaveBeenCalled();
    const logged = JSON.stringify(captureErrorMock.mock.calls[0]?.[0]);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain("Series");

    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: {} }, 429));
    await expect(resolveFolderInput("Series", TOKEN)).rejects.toMatchObject({
      code: "network",
    });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);

    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: {} }, 503));
    await expect(resolveFolderInput("Series", TOKEN)).rejects.toMatchObject({
      code: "network",
    });
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
  });

  it("treats 403 rate limits as network errors and other 403s as permission, never not-found", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      jsonResponse(
        { error: { errors: [{ reason: "rateLimitExceeded" }] } },
        403,
      ),
    );
    await expect(resolveFolderInput("Series", TOKEN)).rejects.toMatchObject({
      code: "network",
    });

    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValueOnce(
      jsonResponse(
        { error: { errors: [{ reason: "insufficientFilePermissions" }] } },
        403,
      ),
    );
    await expect(resolveFolderInput(ID, TOKEN)).rejects.toMatchObject({
      code: "permission",
    });

    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValueOnce(
      jsonResponse(
        { error: { errors: [{ reason: "insufficientFilePermissions" }] } },
        403,
      ),
    );
    await expect(resolveFolderInput("Series", TOKEN)).rejects.toMatchObject({
      code: "permission",
    });

    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: {} }, 401));
    await expect(resolveFolderInput(ID, TOKEN)).rejects.toMatchObject({
      code: "unauthenticated",
    });
  });

  it("returns name, resourceKey and capabilities from files.get", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      getFolderResponse(ID, "Shared Folder", {
        resourceKey: "rk-folder",
        capabilities: {
          canDownload: true,
          canEdit: false,
          canAddChildren: true,
          canDelete: false,
        },
      }),
    );

    const result = await resolveFolderInput(ID, TOKEN);

    expect(result).toEqual({
      kind: "id",
      id: ID,
      name: "Shared Folder",
      path: ["Shared Folder"],
      resourceKey: "rk-folder",
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: true,
        canDelete: false,
      },
    });
  });

  it("sends the link resourceKey header on files.get and propagates parent keys to child lookups", async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      getFolderResponse(ID, "Linked", { resourceKey: "rk-returned" }),
    );
    const linked = await resolveFolderInput(
      `https://drive.google.com/drive/folders/${ID}?resourcekey=rk-link`,
      TOKEN,
    );
    expect(linked.resourceKey).toBe("rk-returned");
    expect(fetchWithAuthMock.mock.calls[0]?.[1]?.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      "X-Goog-Drive-Resource-Keys": `${ID}/rk-link`,
    });

    fetchWithAuthMock.mockReset();
    fetchWithAuthMock
      .mockResolvedValueOnce(
        listFolderResponse("shared-id", "Shared", [], {
          resourceKey: "rk-shared",
          capabilities: { canDownload: true, canEdit: false },
        }),
      )
      .mockResolvedValueOnce(
        listFolderResponse("child-id", "Child", ["shared-id"], {
          resourceKey: "rk-child",
          capabilities: { canEdit: false },
        }),
      );

    const result = await resolveFolderInput("Shared/Child", TOKEN);

    expect(result).toEqual({
      kind: "path",
      id: "child-id",
      name: "Child",
      path: ["Shared", "Child"],
      resourceKey: "rk-child",
      capabilities: { canEdit: false },
    });
    expect(fetchWithAuthMock.mock.calls[0]?.[1]?.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(fetchWithAuthMock.mock.calls[1]?.[1]?.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      "X-Goog-Drive-Resource-Keys": "shared-id/rk-shared",
    });
    expect(calledUrl(1).searchParams.get("q")).toContain(
      "'shared-id' in parents",
    );
  });

  it("throws unauthenticated without a token and invalid-link errors for malformed links", async () => {
    await expect(resolveFolderInput("Series", null)).rejects.toBeInstanceOf(
      FolderResolveError,
    );
    await expect(resolveFolderInput("Series", "")).rejects.toMatchObject({
      code: "unauthenticated",
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();

    await expect(
      resolveFolderInput("https://drive.google.com/drive/my-drive", TOKEN),
    ).rejects.toMatchObject({ code: "idNotFound" });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });
});
