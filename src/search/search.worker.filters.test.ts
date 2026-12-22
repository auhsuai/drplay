import { beforeEach, describe, expect, it } from "vitest";
import {
  handleSearchWorkerMessage,
  isSearchWorkerRequest,
  resetSearchWorkerState,
  type SearchQueryContext,
} from "./search.worker";
import type { PlayCountRow, RecentTrackRow } from "../db/db";
import {
  hitsOf,
  makeDeps,
  makeFile,
  queryFrame,
} from "./search.worker.testUtils";

function context(over: Partial<SearchQueryContext> = {}): SearchQueryContext {
  return {
    mode: "global",
    rootIds: ["root"],
    sortField: "relevance",
    sortDir: "desc",
    filterLanguage: "en",
    ...over,
  };
}

function playRow(id: string, count: number, email = "default"): PlayCountRow {
  return { id, count, userEmail: email, track: {} as never };
}

function recentRow(
  id: string,
  createdAt: number,
  email = "default",
): RecentTrackRow {
  return { id, userEmail: email, createdAt, track: {} as never };
}

describe("search.worker structured filters", () => {
  beforeEach(() => {
    resetSearchWorkerState();
  });

  it("passes filterLanguage and root context through to the engine", async () => {
    const deps = makeDeps({
      files: [makeFile("a", "Song.mp3"), makeFile("b", "Song.flac")],
    });
    await handleSearchWorkerMessage(
      queryFrame(
        700,
        "loai:flac",
        "default",
        context({ filterLanguage: "vi" }),
      ),
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["b"]);
    await handleSearchWorkerMessage(
      queryFrame(
        701,
        "loai:flac",
        "default",
        context({ filterLanguage: "en" }),
      ),
      deps,
    );
    expect(hitsOf(deps.posts)).toEqual([]);
  });

  it("wire guard requires a valid filterLanguage and validates root metadata maps", () => {
    const base = queryFrame(1, "song", "default", context());
    expect(isSearchWorkerRequest(base)).toBe(true);
    const missing = {
      ...base,
      context: {
        mode: "global",
        rootIds: ["root"],
        sortField: "relevance",
        sortDir: "desc",
      },
    };
    expect(isSearchWorkerRequest(missing)).toBe(false);
    const badLang = {
      ...base,
      context: { ...context(), filterLanguage: "fr" },
    };
    expect(isSearchWorkerRequest(badLang)).toBe(false);
    const badNames = {
      ...base,
      context: { ...context(), rootNames: { root: 42 } },
    };
    expect(isSearchWorkerRequest(badNames)).toBe(false);
    const badSources = {
      ...base,
      context: { ...context(), rootSources: { root: "dropbox" } },
    };
    expect(isSearchWorkerRequest(badSources)).toBe(false);
    expect(
      isSearchWorkerRequest({
        ...base,
        context: {
          ...context(),
          rootNames: { root: "Library" },
          rootSources: { root: "shared" },
        },
      }),
    ).toBe(true);
  });

  it("reads owner-scoped playCounts/recentTracks and filters by plays/watched/recent", async () => {
    const now = Date.now();
    const deps = makeDeps({
      files: [
        makeFile("played", "Played.mp3", { userEmail: "me@x" }),
        makeFile("fresh", "Fresh.mp3", { userEmail: "me@x" }),
      ],
      playCounts: [
        playRow("played", 4, "me@x"),
        playRow("fresh", 9, "other@x"),
      ],
      recentTracks: [
        recentRow("played", now - 60_000, "me@x"),
        recentRow("fresh", now - 60_000, "other@x"),
      ],
    });
    await handleSearchWorkerMessage(
      queryFrame(702, "plays:>=2", "me@x", context()),
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["played"]);

    await handleSearchWorkerMessage(
      queryFrame(703, "watched:yes", "me@x", context()),
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["played"]);

    await handleSearchWorkerMessage(
      queryFrame(704, "recent:1", "me@x", context()),
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["played"]);
  });

  it("filters by scope:folder and source:shared using frame context", async () => {
    const deps = makeDeps({
      files: [
        makeFile("foldA", "Folder A", {
          isFolder: true,
          mimeType: "application/vnd.google-apps.folder",
          userEmail: "me@x",
        }),
        makeFile("child", "Child.mp3", {
          parentId: "foldA",
          userEmail: "me@x",
        }),
        makeFile("shared", "Shared.mp3", {
          parentId: "sroot",
          userEmail: "me@x",
        }),
      ],
    });
    const ctx = context({
      rootIds: ["root", "sroot"],
      currentFolderId: "foldA",
      rootNames: { root: "Library", sroot: "Shared" },
      rootSources: { root: "google", sroot: "shared" },
    });
    await handleSearchWorkerMessage(
      queryFrame(705, "scope:folder", "me@x", ctx),
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["child"]);
    await handleSearchWorkerMessage(
      queryFrame(706, "source:shared", "me@x", ctx),
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["shared"]);
    await handleSearchWorkerMessage(
      queryFrame(707, "root:Shared", "me@x", ctx),
      deps,
    );
    expect(hitsOf(deps.posts).map((h) => h.id)).toEqual(["shared"]);
  });
});
