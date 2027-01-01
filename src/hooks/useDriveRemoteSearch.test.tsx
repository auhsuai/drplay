// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { db, type DriveFile } from "../db/db";
import { DEFAULT_USER_EMAIL } from "../utils/storageKeys";
import { useDriveRemoteSearch } from "./useDriveRemoteSearch";
import type { UseDriveRemoteSearchOptions } from "./useDriveRemoteSearch";

// S5: the remote (Drive files.list) half of hybrid search. NOTHING here touches
// the real network: driveFetch is the only network seam and it is mocked, so a
// request that should not happen is directly observable as "0 calls". The real
// Dexie (fake-indexeddb) stays in place because the scope proof reads the local
// mirror (db.files) — that is production behaviour, not a mock.
vi.mock("../utils/driveHttp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/driveHttp")>();
  return { ...actual, driveFetch: vi.fn() };
});
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

import { driveFetch } from "../utils/driveHttp";
import { captureError } from "../utils/errorLog";

const mockedDriveFetch = vi.mocked(driveFetch);
const mockedCaptureError = vi.mocked(captureError);

// A REAL-looking account, deliberately NOT the pre-hydration sentinel: the
// sentinel closes the gate (see R1b), so using "default" here would make every
// request case pass/fail for the wrong reason.
const ACCOUNT = "a@drplay.test";
const ROOT_ID = "root-1";
const FOLDER_A = "folder-A";
const SUB_FOLDER = "sub-1";
const FOLDER_MIME = "application/vnd.google-apps.folder";

// Debounce is 500ms in the hook (one files.list = 100 quota units per settled
// query); the settle window below is deliberately a bit longer than that.
const DEBOUNCE_MS = 500;
const SETTLE_MS = DEBOUNCE_MS + 100;

function makeRow(
  id: string,
  name: string,
  opts: {
    isFolder?: boolean;
    mimeType?: string;
    parentId?: string;
  } = {},
): DriveFile {
  return {
    id,
    name,
    mimeType:
      opts.mimeType ?? (opts.isFolder === true ? FOLDER_MIME : "audio/mpeg"),
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder: opts.isFolder ?? false,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    userEmail: ACCOUNT,
  };
}

// Minimal Response stand-in for a mocked network layer (same shape the other
// Drive hook tests use): only `ok`/`status`/`json` are ever read.
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

interface DriveWireFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  size?: string;
  modifiedTime?: string;
}

function searchBody(
  files: DriveWireFile[],
  extra: { nextPageToken?: string; incompleteSearch?: boolean } = {},
): unknown {
  return { files, ...extra };
}

const DEFAULT_OPTIONS: UseDriveRemoteSearchOptions = {
  token: "tok-1",
  mode: "global",
  rootIds: [FOLDER_A],
  account: ACCOUNT,
};

interface RenderProps {
  query: string;
  options: UseDriveRemoteSearchOptions;
}

function renderRemote(
  query: string,
  overrides: Partial<UseDriveRemoteSearchOptions> = {},
) {
  return renderHook(
    (props: RenderProps) => useDriveRemoteSearch(props.query, props.options),
    { initialProps: { query, options: { ...DEFAULT_OPTIONS, ...overrides } } },
  );
}

function rerenderQuery(
  view: { rerender: (props: RenderProps) => void },
  query: string,
) {
  view.rerender({ query, options: { ...DEFAULT_OPTIONS } });
}

async function waitMs(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

/**
 * The `q` the hook actually built, decoded back to readable text. URLSearchParams
 * encodes spaces as "+", so decodeURIComponent alone is not enough.
 */
function decodedQuery(url: string): string {
  return decodeURIComponent(url).replace(/\+/g, " ");
}

describe("useDriveRemoteSearch", () => {
  beforeEach(async () => {
    await db.files.clear();
    mockedDriveFetch.mockReset();
    mockedCaptureError.mockReset();
  });

  afterEach(async () => {
    await db.files.clear();
  });

  it("R1. gate: short/blank query, recursive mode, no roots, no token -> idle and ZERO requests", async () => {
    mockedDriveFetch.mockResolvedValue(jsonResponse(searchBody([])));

    const short = renderRemote("a");
    const blank = renderRemote("   ");
    const recursive = renderRemote("song", { mode: "recursive" });
    const noRoots = renderRemote("song", { rootIds: [] });
    const noToken = renderRemote("song", { token: null });
    const emptyToken = renderRemote("song", { token: "" });

    for (const view of [
      short,
      blank,
      recursive,
      noRoots,
      noToken,
      emptyToken,
    ]) {
      expect(view.result.current.status).toBe("idle");
      expect(view.result.current.hits).toEqual([]);
      expect(view.result.current.hiddenCount).toBe(0);
      expect(view.result.current.incomplete).toBe(false);
    }

    await waitMs(SETTLE_MS);
    expect(mockedDriveFetch).not.toHaveBeenCalled();

    for (const view of [
      short,
      blank,
      recursive,
      noRoots,
      noToken,
      emptyToken,
    ]) {
      expect(view.result.current.status).toBe("idle");
      view.unmount();
    }
  });

  it("R1a. driveEnabled=false gate (Root Folders source off) -> idle and ZERO requests", async () => {
    mockedDriveFetch.mockResolvedValue(jsonResponse(searchBody([])));

    const view = renderRemote("song", { driveEnabled: false });
    expect(view.result.current.status).toBe("idle");
    expect(view.result.current.hits).toEqual([]);

    await waitMs(SETTLE_MS);
    expect(mockedDriveFetch).not.toHaveBeenCalled();
    expect(view.result.current.status).toBe("idle");
    view.unmount();
  });

  it("R1b. account gate: no account or the pre-hydration sentinel -> idle and ZERO requests", async () => {
    // Why this matters: useDriveExplorer falls back to getCurrentUserEmail(),
    // which returns DEFAULT_USER_EMAIL until the auth store hydrates. A request
    // under that pseudo-account cannot match any mirror row (db.files is keyed
    // by [userEmail+id]), so every Drive hit would be scope-rejected AND each
    // settled query would still burn one files.list = 100 quota units.
    mockedDriveFetch.mockResolvedValue(jsonResponse(searchBody([])));

    const emptyAccount = renderRemote("song", { account: "" });
    const sentinelAccount = renderRemote("song", {
      account: DEFAULT_USER_EMAIL,
    });

    try {
      for (const view of [emptyAccount, sentinelAccount]) {
        expect(view.result.current.status).toBe("idle");
        expect(view.result.current.hits).toEqual([]);
        expect(view.result.current.hiddenCount).toBe(0);
        expect(view.result.current.incomplete).toBe(false);
      }

      await waitMs(SETTLE_MS);
      expect(mockedDriveFetch).not.toHaveBeenCalled();

      for (const view of [emptyAccount, sentinelAccount]) {
        expect(view.result.current.status).toBe("idle");
      }
    } finally {
      // Always unmount: a mounted hook keeps its debounce timer alive and would
      // fire into the NEXT test's mock counters, turning one real failure into a
      // cascade of misleading ones.
      emptyAccount.unmount();
      sentinelAccount.unmount();
    }
  });

  it("R1c. folder mode keeps the remote gate closed: idle and ZERO requests", async () => {
    // Folder mode is local-only by contract: the remote half must never be
    // dispatched for it (0 quota units), exactly like recursive mode (R1).
    mockedDriveFetch.mockResolvedValue(jsonResponse(searchBody([])));

    const view = renderRemote("song", { mode: "folder" });
    expect(view.result.current.status).toBe("idle");
    expect(view.result.current.hits).toEqual([]);
    expect(view.result.current.hiddenCount).toBe(0);

    await waitMs(SETTLE_MS);
    expect(mockedDriveFetch).not.toHaveBeenCalled();
    expect(view.result.current.status).toBe("idle");
    view.unmount();
  });

  it("R1d. any valid structured filter condition disables remote search (zero requests)", async () => {
    mockedDriveFetch.mockResolvedValue(jsonResponse(searchBody([])));

    const enStructured = renderRemote("song type:flac");
    const viStructured = renderRemote("loai:flac", { filterLanguage: "vi" });
    // In English `loai:flac` is not a valid condition, so the remote gate stays
    // open for the plain name token (existing free-text behaviour preserved).
    const enInvalidViAlias = renderRemote("song loai:flac");

    for (const view of [enStructured, viStructured]) {
      expect(view.result.current.status).toBe("idle");
    }
    await waitMs(SETTLE_MS);
    expect(mockedDriveFetch).toHaveBeenCalledTimes(1);
    expect(decodedQuery(String(mockedDriveFetch.mock.calls[0]?.[0]))).toContain(
      "name contains 'song'",
    );
    expect(mockedDriveFetch).toHaveBeenCalledTimes(1);
    enStructured.unmount();
    viStructured.unmount();
    enInvalidViAlias.unmount();
  });

  it("R2. a valid query issues ONE allDrives request after the debounce and maps the rows", async () => {
    // Mirror row proves the ancestor chain offline: the hit's parent is a
    // sub-folder the sync has already stored, whose parent is the root.
    await db.files.bulkPut([
      makeRow(FOLDER_A, "Root A", { isFolder: true, parentId: ROOT_ID }),
      makeRow(SUB_FOLDER, "Sub", { isFolder: true, parentId: FOLDER_A }),
    ]);
    mockedDriveFetch.mockResolvedValue(
      jsonResponse(
        searchBody([
          {
            id: "f1",
            name: "Song one.mp3",
            mimeType: "audio/mpeg",
            parents: [SUB_FOLDER],
            size: "2048",
            modifiedTime: "2024-05-01T00:00:00.000Z",
          },
        ]),
      ),
    );

    const view = renderRemote("song");
    expect(view.result.current.status).toBe("pending");

    await waitMs(SETTLE_MS);

    expect(mockedDriveFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockedDriveFetch.mock.calls[0] ?? [];
    expect(String(url)).toContain("corpora=allDrives");
    expect(String(url)).toContain("pageSize=1000");
    expect(decodedQuery(String(url))).toContain("name contains 'song'");
    expect(init?.headers).toEqual({ Authorization: "Bearer tok-1" });

    expect(view.result.current.status).toBe("success");
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["f1"]);
    const hit = view.result.current.hits[0];
    expect(hit?.title).toBe("Song one");
    expect(hit?.size).toBe(2048);
    expect(hit?.parentId).toBe(SUB_FOLDER);
    expect(view.result.current.hiddenCount).toBe(0);
    expect(view.result.current.incomplete).toBe(false);
    expect(mockedCaptureError).not.toHaveBeenCalled();
    view.unmount();
  });

  it("R3. a non-playable row (song.txt) never reaches the hits", async () => {
    await db.files.put(
      makeRow(FOLDER_A, "Root A", { isFolder: true, parentId: ROOT_ID }),
    );
    mockedDriveFetch.mockResolvedValue(
      jsonResponse(
        searchBody([
          {
            id: "t1",
            name: "song.txt",
            mimeType: "text/plain",
            parents: [FOLDER_A],
          },
          {
            id: "f1",
            name: "song.mp3",
            mimeType: "audio/mpeg",
            parents: [FOLDER_A],
          },
        ]),
      ),
    );

    const view = renderRemote("song");
    await waitMs(SETTLE_MS);

    expect(view.result.current.status).toBe("success");
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["f1"]);
    // A filtered non-media row is not a "hidden Drive match": it was never a
    // candidate of this feature.
    expect(view.result.current.hiddenCount).toBe(0);
    view.unmount();
  });

  it("R4. a row whose ancestor chain ends outside every root is hidden, not shown", async () => {
    await db.files.bulkPut([
      makeRow(FOLDER_A, "Root A", { isFolder: true, parentId: ROOT_ID }),
      // Outside branch: known folder whose parent the mirror does not hold, so
      // the walk asks Drive and gets a proven terminal (no parent at all).
      makeRow("outside-A", "Other folder", {
        isFolder: true,
        parentId: "orphan-1",
      }),
    ]);
    mockedDriveFetch.mockImplementation((url: string) => {
      if (url.includes("fields=parents")) {
        return Promise.resolve(jsonResponse({ parents: [] }));
      }
      return Promise.resolve(
        jsonResponse(
          searchBody([
            {
              id: "f1",
              name: "song inside.mp3",
              mimeType: "audio/mpeg",
              parents: [FOLDER_A],
            },
            {
              id: "x1",
              name: "song outside.mp3",
              mimeType: "audio/mpeg",
              parents: ["outside-A"],
            },
          ]),
        ),
      );
    });

    const view = renderRemote("song");
    await waitMs(SETTLE_MS);

    expect(view.result.current.status).toBe("success");
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["f1"]);
    expect(view.result.current.hiddenCount).toBe(1);
    // The list request + the ONE parents lookup the proof needed.
    expect(mockedDriveFetch).toHaveBeenCalledTimes(2);
    const parentsCall = mockedDriveFetch.mock.calls.find(([url]) =>
      url.includes("fields=parents"),
    );
    expect(String(parentsCall?.[0])).toContain(
      `/files/${encodeURIComponent("orphan-1")}?fields=parents`,
    );
    expect(String(parentsCall?.[0])).toContain("supportsAllDrives=true");
    view.unmount();
  });

  it("R5. a non-ok response is a controlled failure: status error, no hits, sanitized log", async () => {
    mockedDriveFetch.mockResolvedValue(jsonResponse({ files: [] }, 500));

    const view = renderRemote("secret song name");
    await waitMs(SETTLE_MS);

    expect(view.result.current.status).toBe("error");
    expect(view.result.current.hits).toEqual([]);
    expect(view.result.current.hiddenCount).toBe(0);
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    const entry = mockedCaptureError.mock.calls[0]?.[0];
    expect(entry?.level).toBe("warn");
    expect(entry?.source).toBe("driveSearch");
    expect(entry?.message).toBe("drive-search-failed (status=500)");
    // The query is user data: it must never reach the log.
    expect(entry?.message).not.toContain("secret song name");
    expect(entry?.message).not.toContain("song");
    view.unmount();
  });

  it("R5b. an unparseable body is a controlled failure, not a crash", async () => {
    mockedDriveFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.reject(new SyntaxError("invalid json")),
    } as unknown as Response);

    const view = renderRemote("song");
    await waitMs(SETTLE_MS);

    expect(view.result.current.status).toBe("error");
    expect(view.result.current.hits).toEqual([]);
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError.mock.calls[0]?.[0]?.message).toBe(
      "drive-search-failed: invalid-body",
    );
    view.unmount();
  });

  it("R6. changing the query aborts the in-flight request and the NEW query's hits win", async () => {
    await db.files.put(
      makeRow(FOLDER_A, "Root A", { isFolder: true, parentId: ROOT_ID }),
    );
    let firstSignal: AbortSignal | undefined;
    mockedDriveFetch
      .mockImplementationOnce((_url, init) => {
        const signal = init?.signal ?? undefined;
        firstSignal = signal;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      })
      .mockResolvedValue(
        jsonResponse(
          searchBody([
            {
              id: "g1",
              name: "Track new.mp3",
              mimeType: "audio/mpeg",
              parents: [FOLDER_A],
            },
          ]),
        ),
      );

    const view = renderRemote("song");
    await waitMs(SETTLE_MS);
    expect(mockedDriveFetch).toHaveBeenCalledTimes(1);
    expect(view.result.current.status).toBe("pending");

    rerenderQuery(view, "track");
    // Aborted IMMEDIATELY and the previous query's hits are gone in the same
    // commit (nothing from "song" may be visible under "track").
    expect(firstSignal?.aborted).toBe(true);
    expect(view.result.current.hits).toEqual([]);
    expect(view.result.current.status).toBe("pending");

    await waitMs(SETTLE_MS);
    expect(mockedDriveFetch).toHaveBeenCalledTimes(2);
    expect(view.result.current.status).toBe("success");
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["g1"]);
    // A caller abort is not an error: nothing is logged.
    expect(mockedCaptureError).not.toHaveBeenCalled();
    view.unmount();
  });

  it("R7. two query changes inside the debounce window collapse into ONE request (the last query)", async () => {
    mockedDriveFetch.mockResolvedValue(jsonResponse(searchBody([])));

    const view = renderRemote("so");
    await waitMs(200);
    rerenderQuery(view, "song");
    await waitMs(200);
    rerenderQuery(view, "song x");
    expect(mockedDriveFetch).not.toHaveBeenCalled();

    await waitMs(SETTLE_MS);
    expect(mockedDriveFetch).toHaveBeenCalledTimes(1);
    const queried = decodedQuery(String(mockedDriveFetch.mock.calls[0]?.[0]));
    expect(queried).toContain("name contains 'song'");
    expect(queried).toContain("name contains 'x'");
    // The first, abandoned query must not survive into the request.
    expect(queried).not.toContain("name contains 'so'");
    view.unmount();
  });

  it("R8. nextPageToken / incompleteSearch surface as incomplete", async () => {
    await db.files.put(
      makeRow(FOLDER_A, "Root A", { isFolder: true, parentId: ROOT_ID }),
    );
    mockedDriveFetch.mockResolvedValue(
      jsonResponse(
        searchBody(
          [
            {
              id: "f1",
              name: "song.mp3",
              mimeType: "audio/mpeg",
              parents: [FOLDER_A],
            },
          ],
          { nextPageToken: "page-2" },
        ),
      ),
    );

    const view = renderRemote("song");
    await waitMs(SETTLE_MS);
    expect(view.result.current.status).toBe("success");
    expect(view.result.current.incomplete).toBe(true);
    view.unmount();

    // The other half of the contract: incompleteSearch alone is also enough.
    mockedDriveFetch.mockResolvedValue(
      jsonResponse(searchBody([], { incompleteSearch: true })),
    );
    const second = renderRemote("song");
    await waitMs(SETTLE_MS);
    expect(second.result.current.status).toBe("success");
    expect(second.result.current.incomplete).toBe(true);
    second.unmount();

    // ...and a complete answer stays complete.
    mockedDriveFetch.mockResolvedValue(jsonResponse(searchBody([])));
    const third = renderRemote("song");
    await waitMs(SETTLE_MS);
    expect(third.result.current.incomplete).toBe(false);
    third.unmount();
  });

  it("R9. switching account hides the old hits, re-dispatches, and does NOT reuse the parents cache", async () => {
    // The folder is unknown to the mirror for BOTH accounts, so the scope proof
    // has to ask Drive for its parents — that call is the observable side of the
    // account-scoped ancestor cache.
    mockedDriveFetch.mockImplementation((url: string) => {
      if (url.includes("fields=parents")) {
        return Promise.resolve(jsonResponse({ parents: [FOLDER_A] }));
      }
      return Promise.resolve(
        jsonResponse(
          searchBody([
            {
              id: "f1",
              name: "song one.mp3",
              mimeType: "audio/mpeg",
              parents: ["unknown-folder"],
            },
          ]),
        ),
      );
    });

    const view = renderRemote("song", { account: "a@x" });
    await waitMs(SETTLE_MS);
    expect(view.result.current.status).toBe("success");
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["f1"]);
    // list + the one parents lookup account A needed.
    expect(mockedDriveFetch).toHaveBeenCalledTimes(2);

    view.rerender({
      query: "song",
      options: { ...DEFAULT_OPTIONS, account: "b@x" },
    });
    // SAME commit: the account is part of the identity, so the previous answer
    // is hidden immediately and the lifecycle reports pending.
    expect(view.result.current.hits).toEqual([]);
    expect(view.result.current.status).toBe("pending");

    await waitMs(SETTLE_MS);
    expect(view.result.current.status).toBe("success");
    expect(view.result.current.hits.map((h) => h.id)).toEqual(["f1"]);

    const listCalls = mockedDriveFetch.mock.calls.filter(
      ([url]) => !url.includes("fields=parents"),
    );
    const parentsCalls = mockedDriveFetch.mock.calls.filter(([url]) =>
      url.includes("fields=parents"),
    );
    // A NEW dispatch for the new account, for the same query.
    expect(listCalls).toHaveLength(2);
    expect(listCalls[1]?.[0]).toBe(listCalls[0]?.[0]);
    // The parents answer cached under account A must be unreachable for account
    // B: the same folder id is looked up once per account, never shared.
    expect(parentsCalls).toHaveLength(2);
    expect(parentsCalls[1]?.[0]).toBe(parentsCalls[0]?.[0]);
    view.unmount();
  });
});
