// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { db, type DriveFile } from "../db/db";
import { useDriveSearch } from "./useDriveSearch";
import { useDriveRemoteSearch } from "./useDriveRemoteSearch";
import type {
  DriveRemoteSearchState,
  UseDriveRemoteSearchOptions,
} from "./useDriveRemoteSearch";
import type { SearchHit } from "../search/searchEngine";
import { useDriveStore } from "../store/driveStore";
import { resetSearchWorkerState } from "../search/search.worker";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { writeSearchSources } from "../utils/searchSources";

// S5: the merge wiring of useDriveSearch. The remote half is fully mocked (no
// network, no timer) so the ONLY thing under test is "local engine result +
// remote page -> one list with the local hit winning the id clash, and the
// worker's cap bookkeeping preserved". The local path is the REAL inline engine
// over fake-indexeddb, exactly like useDriveSearch.test.tsx.
vi.mock("./useDriveRemoteSearch", () => ({
  useDriveRemoteSearch: vi.fn(),
}));

const mockedRemote = vi.mocked(useDriveRemoteSearch);

const ROOT_ID = "root";
const FOLDER_A = "folder-A";
const ACCOUNT = "default";
const TOKEN = "tok-1";
// Mirrors GLOBAL_SEARCH_LIMIT in the hook (not exported: it is a cap, not API).
const GLOBAL_SEARCH_LIMIT = 500;

const IDLE_REMOTE: DriveRemoteSearchState = {
  hits: [],
  status: "idle",
  hiddenCount: 0,
  incomplete: false,
};

function makeFile(
  id: string,
  name: string,
  opts: { isFolder?: boolean; mimeType?: string; parentId?: string } = {},
): DriveFile {
  return {
    id,
    name,
    mimeType: opts.mimeType ?? "audio/mpeg",
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder: opts.isFolder ?? false,
    size: 1000,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    userEmail: ACCOUNT,
  };
}

// A Drive-only hit exactly as driveRowToSearchHit produces it: score 0, no
// artist, title = filename minus extension.
function remoteHit(id: string, name: string, parentId = FOLDER_A): SearchHit {
  return {
    id,
    score: 0,
    name,
    isFolder: false,
    title: name.replace(/\.mp3$/u, ""),
    artist: null,
    parentId,
    mimeType: "audio/mpeg",
  };
}

function setRemote(state: Partial<DriveRemoteSearchState>): void {
  mockedRemote.mockReturnValue({ ...IDLE_REMOTE, ...state });
}

// Last render's call (lib is ES2020: no Array.prototype.at).
function lastRemoteCall():
  [query: string, options: UseDriveRemoteSearchOptions] | undefined {
  const calls = mockedRemote.mock.calls;
  return calls[calls.length - 1];
}

async function settle(
  view: {
    result: {
      current: {
        setSearchQuery: (v: string) => void;
      };
    };
  },
  query: string,
) {
  act(() => {
    view.result.current.setSearchQuery(query);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 350));
  });
}

describe("useDriveSearch + remote merge", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    mockedRemote.mockReset();
    setRemote({});
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: FOLDER_A, name: "Root A" }],
      });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
    });
  });

  it("M1. local id wins the clash: the local hit keeps its title and appears once", async () => {
    await db.files.bulkPut([
      makeFile("a1", "Song.mp3", { parentId: FOLDER_A }),
    ]);
    setRemote({
      hits: [remoteHit("a1", "Remote name.mp3")],
      status: "success",
    });

    const view = renderHook(() => useDriveSearch(ROOT_ID, TOKEN, ACCOUNT));
    await settle(view, "song");

    const items = view.result.current.globalSearchItems;
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe("a1");
    // "Song" is the LOCAL title (filename minus extension of "Song.mp3");
    // "Remote name" would prove the remote object overwrote it.
    expect(items[0]?.title).toBe("Song");
    view.unmount();
  });

  it("M2. a Drive-only file appears AFTER the local hits and maps like any hit", async () => {
    await db.files.bulkPut([
      makeFile("a1", "Song local.mp3", { parentId: FOLDER_A }),
    ]);
    setRemote({
      hits: [remoteHit("r1", "Remote song.mp3")],
      status: "success",
    });

    const view = renderHook(() => useDriveSearch(ROOT_ID, TOKEN, ACCOUNT));
    await settle(view, "song");

    const items = view.result.current.globalSearchItems;
    expect(items.map((i) => i.id)).toEqual(["a1", "r1"]);
    const remote = items[1];
    expect(remote?.title).toBe("Remote song");
    expect(remote?.trackInfo?.parentName).toBe("drive.search_result");
    expect(remote?.trackInfo?.originalName).toBe("Remote song.mp3");
    view.unmount();
  });

  it("M3. searchTotalMatches = worker total + the hits remote actually added (dedupe excluded)", async () => {
    await db.files.bulkPut([
      makeFile("a1", "Song one.mp3", { parentId: FOLDER_A }),
      makeFile("a2", "Song two.mp3", { parentId: FOLDER_A }),
    ]);
    // One NEW remote id and one duplicate of a local id: only the new one counts.
    setRemote({
      hits: [
        remoteHit("r1", "Song remote.mp3"),
        remoteHit("a1", "Song dup.mp3"),
      ],
      status: "success",
    });

    const view = renderHook(() => useDriveSearch(ROOT_ID, TOKEN, ACCOUNT));
    await settle(view, "song");

    expect(view.result.current.searchTotalMatches).toBe(3);
    expect(view.result.current.searchTruncated).toBe(false);
    expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
      "a1",
      "a2",
      "r1",
    ]);
    view.unmount();
  });

  it("M4. searchTruncated turns true when the merged list passes the 500 cap", async () => {
    const remoteOnly = Array.from({ length: GLOBAL_SEARCH_LIMIT + 1 }, (_, i) =>
      remoteHit(`r-${String(i)}`, `Remote song ${String(i)}.mp3`),
    );
    setRemote({ hits: remoteOnly, status: "success" });

    const view = renderHook(() => useDriveSearch(ROOT_ID, TOKEN, ACCOUNT));
    await settle(view, "song");

    // Local engine answers zero hits for this query, so the whole page is remote.
    expect(view.result.current.globalSearchItems).toHaveLength(
      GLOBAL_SEARCH_LIMIT,
    );
    expect(view.result.current.searchTotalMatches).toBe(
      GLOBAL_SEARCH_LIMIT + 1,
    );
    expect(view.result.current.searchTruncated).toBe(true);
    view.unmount();
  });

  it("M5. remote idle -> results, cap bookkeeping and the single loading flag are exactly the local-only behaviour", async () => {
    await db.files.bulkPut([
      makeFile("a1", "Song one.mp3", { parentId: FOLDER_A }),
      makeFile("a2", "Song two.mp3", { parentId: FOLDER_A }),
    ]);
    setRemote({});

    const view = renderHook(() => useDriveSearch(ROOT_ID, TOKEN, ACCOUNT));
    await settle(view, "song");

    expect(
      view.result.current.globalSearchItems.map((i) => i.id).sort(),
    ).toEqual(["a1", "a2"]);
    expect(view.result.current.searchTotalMatches).toBe(2);
    expect(view.result.current.searchTruncated).toBe(false);
    // A remote half that never issued a request (idle gate) cannot hold the
    // single spinner open: once the local worker settled, loading is over.
    expect(view.result.current.searchLoading).toBe(false);
    view.unmount();
  });

  it("M6. a failed remote half leaves the local results intact and stops the spinner", async () => {
    await db.files.bulkPut([
      makeFile("a1", "Song one.mp3", { parentId: FOLDER_A }),
    ]);
    setRemote({
      hits: [],
      status: "error",
      hiddenCount: 3,
      incomplete: true,
    });

    const view = renderHook(() => useDriveSearch(ROOT_ID, TOKEN, ACCOUNT));
    await settle(view, "song");

    // Fail soft: a remote error is a missing half, not a failed search.
    expect(view.result.current.searchLoading).toBe(false);
    expect(view.result.current.searchStatus).toBe("success");
    expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
      "a1",
    ]);

    const lastCall = lastRemoteCall();
    expect(lastCall?.[0]).toBe("song");
    expect(lastCall?.[1].token).toBe(TOKEN);
    expect(lastCall?.[1].mode).toBe("global");
    expect(lastCall?.[1].account).toBe(ACCOUNT);
    expect(lastCall?.[1].rootIds).toEqual([FOLDER_A]);
    view.unmount();
  });

  it("M7. no token / no account -> the remote options fall back to the safe empty values", async () => {
    const view = renderHook(() => useDriveSearch(ROOT_ID));
    await settle(view, "song");

    const lastCall = lastRemoteCall();
    expect(lastCall?.[1].token).toBeNull();
    expect(lastCall?.[1].account).toBe("");
    view.unmount();
  });

  it("M8. remote pending holds the single loading flag open while local hits are already shown", async () => {
    await db.files.bulkPut([
      makeFile("a1", "Song local.mp3", { parentId: FOLDER_A }),
    ]);
    setRemote({ hits: [], status: "pending" });

    const view = renderHook(() => useDriveSearch(ROOT_ID, TOKEN, ACCOUNT));
    await settle(view, "song");

    // Local settled, remote still in flight: one flag, one spinner, and the
    // local result is NOT withheld waiting for Drive.
    expect(view.result.current.searchStatus).toBe("success");
    expect(view.result.current.searchLoading).toBe(true);
    expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
      "a1",
    ]);
    view.unmount();
  });

  it("M9. the remote half settling later appends through the SAME merge and clears the flag", async () => {
    await db.files.bulkPut([
      makeFile("a1", "Song local.mp3", { parentId: FOLDER_A }),
    ]);
    setRemote({ hits: [], status: "pending" });

    const view = renderHook(() => useDriveSearch(ROOT_ID, TOKEN, ACCOUNT));
    await settle(view, "song");
    expect(view.result.current.searchLoading).toBe(true);
    expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
      "a1",
    ]);

    setRemote({
      hits: [remoteHit("r1", "Song remote.mp3")],
      status: "success",
    });
    act(() => {
      view.rerender();
    });

    expect(view.result.current.searchLoading).toBe(false);
    expect(
      view.result.current.globalSearchItems.map((i) => i.id).sort(),
    ).toEqual(["a1", "r1"]);
    view.unmount();
  });

  it("M11. gates remote Drive at Root Folders by the drive source (shared counts as Drive)", async () => {
    writeSearchSources({ web: true, drive: false, telegram: true });
    const view = renderHook(() =>
      useDriveSearch(VIRTUAL_ROOT_ID, TOKEN, ACCOUNT),
    );
    await settle(view, "song");
    expect(lastRemoteCall()?.[1].driveEnabled).toBe(false);

    act(() => {
      writeSearchSources({ web: true, drive: true, telegram: false });
    });
    expect(lastRemoteCall()?.[1].driveEnabled).toBe(true);
    expect(lastRemoteCall()?.[1].rootIds).toEqual([FOLDER_A]);
    view.unmount();
  });

  it("M10. merged hits keep ONE shared sort (name asc), never 'local first then remote appended'", async () => {
    await db.files.bulkPut([
      makeFile("zeta", "Zeta song.mp3", { parentId: FOLDER_A }),
    ]);
    setRemote({
      hits: [remoteHit("alpha", "Alpha song.mp3")],
      status: "success",
    });

    const view = renderHook(() => useDriveSearch(ROOT_ID, TOKEN, ACCOUNT));
    await settle(view, "song");
    act(() => {
      view.result.current.setSearchSort({ field: "name", dir: "asc" });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 350));
    });

    // The remote hit sorts BEFORE the local one: the merge re-ranks, it does
    // not concatenate the two halves.
    expect(view.result.current.globalSearchItems.map((i) => i.id)).toEqual([
      "alpha",
      "zeta",
    ]);
    expect(view.result.current.searchLoading).toBe(false);
    view.unmount();
  });
});
