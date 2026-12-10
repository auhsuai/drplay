import { describe, it, expect } from "vitest";
import {
  DRIVE_SEARCH_FIELDS,
  DRIVE_SEARCH_ORDER_BY,
  DRIVE_SEARCH_PAGE_SIZE,
  DRIVE_SEARCH_REMOTE_LIMIT,
  buildDriveSearchNameClause,
  buildDriveSearchUrl,
  driveRowToSearchHit,
  escapeDriveQueryLiteral,
  parseDriveSearchResponse,
} from "./driveSearchQuery";
import { FOLDER_MIME } from "../utils/driveTypes";

// Contract tests for the pure Drive `files.list` layer of hybrid search (S2).
// Nothing here touches the network: the module only builds the request URL and
// narrows the response, so these cases pin the wire format and the narrowing
// rules that the remote-search hook (S5) will rely on.

const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";

describe("escapeDriveQueryLiteral", () => {
  it("escapes a single quote with a backslash", () => {
    expect(escapeDriveQueryLiteral("it's")).toBe("it\\'s");
  });

  it("escapes a backslash by doubling it", () => {
    expect(escapeDriveQueryLiteral("\\authors")).toBe("\\\\authors");
  });

  it("escapes backslashes BEFORE quotes so an inserted backslash is not doubled", () => {
    // Input characters: \ then '. Backslash pass -> \\' ; quote pass -> \\\'
    // (docs example: `name contains 'quinn\'s paper\\essay'`).
    expect(escapeDriveQueryLiteral("\\'")).toBe("\\\\\\'");
    expect(escapeDriveQueryLiteral("quinn's paper\\essay")).toBe(
      "quinn\\'s paper\\\\essay",
    );
  });

  it("leaves a plain value untouched", () => {
    expect(escapeDriveQueryLiteral("one piece")).toBe("one piece");
  });
});

describe("buildDriveSearchNameClause", () => {
  it("returns null for an empty query", () => {
    expect(buildDriveSearchNameClause("")).toBeNull();
  });

  it("returns null for a whitespace-only query", () => {
    expect(buildDriveSearchNameClause("   \t\n  ")).toBeNull();
  });

  it("emits one clause for a single ASCII token", () => {
    expect(buildDriveSearchNameClause("one")).toBe("name contains 'one'");
  });

  it("joins several tokens with AND", () => {
    expect(buildDriveSearchNameClause("one piece")).toBe(
      "name contains 'one' and name contains 'piece'",
    );
  });

  it("collapses repeated whitespace before splitting", () => {
    expect(buildDriveSearchNameClause("  one \t piece \n")).toBe(
      "name contains 'one' and name contains 'piece'",
    );
  });

  it("adds a diacritic-free OR variant for a Vietnamese token", () => {
    expect(buildDriveSearchNameClause("Bài")).toBe(
      "(name contains 'Bài' or name contains 'bai')",
    );
  });

  it("keeps ASCII tokens as a single clause next to a diacritic token", () => {
    expect(buildDriveSearchNameClause("Bài Hát")).toBe(
      "(name contains 'Bài' or name contains 'bai') and (name contains 'Hát' or name contains 'hat')",
    );
  });

  it("adds the OR variant for uppercase Đ (normalizeText -> d)", () => {
    expect(buildDriveSearchNameClause("ĐEF")).toBe(
      "(name contains 'ĐEF' or name contains 'def')",
    );
  });

  it("escapes quotes and backslashes inside a token", () => {
    expect(buildDriveSearchNameClause("it's")).toBe("name contains 'it\\'s'");
  });

  it("escapes the diacritic-free variant too", () => {
    // normalizeText("Bài's") === "bai's" -> the variant needs its own escape.
    expect(buildDriveSearchNameClause("Bài's")).toBe(
      "(name contains 'Bài\\'s' or name contains 'bai\\'s')",
    );
  });
});

describe("buildDriveSearchUrl", () => {
  it("returns null when there is no usable token", () => {
    expect(buildDriveSearchUrl("   ")).toBeNull();
  });

  it("targets the files.list endpoint with every required parameter", () => {
    const url = buildDriveSearchUrl("one piece");
    expect(url).not.toBeNull();
    const parsed = new URL(url as string);

    expect(`${parsed.origin}${parsed.pathname}`).toBe(DRIVE_FILES_URL);
    expect(parsed.searchParams.get("q")).toBe(
      "(name contains 'one' and name contains 'piece') and trashed=false",
    );
    expect(parsed.searchParams.get("fields")).toBe(DRIVE_SEARCH_FIELDS);
    expect(parsed.searchParams.get("orderBy")).toBe(DRIVE_SEARCH_ORDER_BY);
    expect(parsed.searchParams.get("pageSize")).toBe(
      String(DRIVE_SEARCH_PAGE_SIZE),
    );
    expect(parsed.searchParams.get("corpora")).toBe("allDrives");
    expect(parsed.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(parsed.searchParams.get("supportsAllDrives")).toBe("true");
  });

  it("never leaks a raw quote or space into the URL", () => {
    const url = buildDriveSearchUrl("Bài Hát") as string;
    expect(url).not.toContain("'");
    expect(url).not.toContain(" ");
    expect(url).toContain("name+contains");
  });

  it("pins the documented parameter values", () => {
    expect(DRIVE_SEARCH_PAGE_SIZE).toBe(1000);
    expect(DRIVE_SEARCH_REMOTE_LIMIT).toBe(100);
    expect(DRIVE_SEARCH_ORDER_BY).toBe("modifiedTime desc");
    expect(DRIVE_SEARCH_FIELDS).toContain("nextPageToken");
    expect(DRIVE_SEARCH_FIELDS).toContain("incompleteSearch");
    expect(DRIVE_SEARCH_FIELDS).toContain("parents");
  });
});

describe("parseDriveSearchResponse", () => {
  it("returns an empty page for a non-object body", () => {
    expect(parseDriveSearchResponse(null)).toEqual({
      rows: [],
      nextPageToken: null,
      incompleteSearch: false,
    });
    expect(parseDriveSearchResponse("nope").rows).toEqual([]);
    expect(parseDriveSearchResponse([1, 2]).rows).toEqual([]);
  });

  it("returns an empty page when files is not an array", () => {
    expect(parseDriveSearchResponse({ files: "x" })).toEqual({
      rows: [],
      nextPageToken: null,
      incompleteSearch: false,
    });
  });

  it("drops malformed rows and keeps usable ones", () => {
    const parsed = parseDriveSearchResponse({
      files: [
        null,
        "row",
        { name: "no-id.mp3", mimeType: "audio/mpeg" },
        { id: "a", name: "", mimeType: "audio/mpeg" },
        { id: "b", name: "no-mime.mp3", mimeType: 42 },
        { id: "c", name: "ok.mp3", mimeType: "audio/mpeg" },
      ],
    });
    expect(parsed.rows.map((row) => row.id)).toEqual(["c"]);
  });

  it("converts the int64 size string to a number and drops garbage", () => {
    const parsed = parseDriveSearchResponse({
      files: [
        { id: "a", name: "a.mp3", mimeType: "audio/mpeg", size: "1024" },
        { id: "b", name: "b.mp3", mimeType: "audio/mpeg", size: "garbage" },
        { id: "c", name: "c.mp3", mimeType: "audio/mpeg", size: 1024 },
        { id: "d", name: "d.mp3", mimeType: "audio/mpeg", size: "" },
      ],
    });
    expect(parsed.rows[0]?.size).toBe(1024);
    expect(parsed.rows[1]?.size).toBeUndefined();
    expect(parsed.rows[2]?.size).toBeUndefined();
    expect(parsed.rows[3]?.size).toBeUndefined();
  });

  it("keeps only string elements of parents and leaves absent parents undefined", () => {
    const parsed = parseDriveSearchResponse({
      files: [
        {
          id: "a",
          name: "a.mp3",
          mimeType: "audio/mpeg",
          parents: ["p1", 7, null, "p2"],
        },
        { id: "b", name: "b.mp3", mimeType: "audio/mpeg" },
        { id: "c", name: "c.mp3", mimeType: "audio/mpeg", parents: "p1" },
      ],
    });
    expect(parsed.rows[0]?.parents).toEqual(["p1", "p2"]);
    expect(parsed.rows[1]).not.toHaveProperty("parents");
    expect(parsed.rows[2]).not.toHaveProperty("parents");
  });

  it("keeps a non-empty modifiedTime and drops empty/non-string values", () => {
    const parsed = parseDriveSearchResponse({
      files: [
        {
          id: "a",
          name: "a.mp3",
          mimeType: "audio/mpeg",
          modifiedTime: "2026-12-01T10:00:00.000Z",
        },
        { id: "b", name: "b.mp3", mimeType: "audio/mpeg", modifiedTime: "" },
        { id: "c", name: "c.mp3", mimeType: "audio/mpeg", modifiedTime: 1 },
        { id: "d", name: "d.mp3", mimeType: "audio/mpeg" },
      ],
    });
    expect(parsed.rows[0]?.modifiedTime).toBe("2026-12-01T10:00:00.000Z");
    expect(parsed.rows[1]?.modifiedTime).toBeUndefined();
    expect(parsed.rows[2]?.modifiedTime).toBeUndefined();
    expect(parsed.rows[3]?.modifiedTime).toBeUndefined();
  });

  it("narrows nextPageToken to a non-empty string or null", () => {
    expect(
      parseDriveSearchResponse({ nextPageToken: "tok" }).nextPageToken,
    ).toBe("tok");
    expect(
      parseDriveSearchResponse({ nextPageToken: "" }).nextPageToken,
    ).toBeNull();
    expect(
      parseDriveSearchResponse({ nextPageToken: 42 }).nextPageToken,
    ).toBeNull();
    expect(parseDriveSearchResponse({}).nextPageToken).toBeNull();
  });

  it("only accepts a literal true for incompleteSearch", () => {
    expect(
      parseDriveSearchResponse({ incompleteSearch: true }).incompleteSearch,
    ).toBe(true);
    expect(
      parseDriveSearchResponse({ incompleteSearch: "true" }).incompleteSearch,
    ).toBe(false);
    expect(parseDriveSearchResponse({}).incompleteSearch).toBe(false);
  });
});

describe("driveRowToSearchHit", () => {
  it("maps a folder row without stripping its name", () => {
    const hit = driveRowToSearchHit({
      id: "folder-1",
      name: "My Album",
      mimeType: FOLDER_MIME,
      parents: ["root-1"],
    });
    expect(hit).toEqual({
      id: "folder-1",
      score: 0,
      name: "My Album",
      isFolder: true,
      title: "My Album",
      artist: null,
      parentId: "root-1",
      mimeType: FOLDER_MIME,
    });
  });

  it("maps an audio row with extension stripped and optional fields copied", () => {
    const hit = driveRowToSearchHit({
      id: "audio-1",
      name: "Song.mp3",
      mimeType: "audio/mpeg",
      size: 4096,
      modifiedTime: "2026-12-01T10:00:00.000Z",
      parents: ["folder-1", "folder-2"],
    });
    expect(hit).toEqual({
      id: "audio-1",
      score: 0,
      name: "Song.mp3",
      isFolder: false,
      title: "Song",
      artist: null,
      parentId: "folder-1",
      mimeType: "audio/mpeg",
      size: 4096,
      modifiedTime: "2026-12-01T10:00:00.000Z",
    });
  });

  it("maps a video row", () => {
    const hit = driveRowToSearchHit({
      id: "video-1",
      name: "Clip.mkv",
      mimeType: "video/x-matroska",
    });
    expect(hit?.isFolder).toBe(false);
    expect(hit?.title).toBe("Clip");
  });

  it("drops a non-playable, non-folder row", () => {
    expect(
      driveRowToSearchHit({
        id: "txt-1",
        name: "song.txt",
        mimeType: "text/plain",
        parents: ["folder-1"],
      }),
    ).toBeNull();
  });

  it("uses an empty parentId when parents are missing", () => {
    const hit = driveRowToSearchHit({
      id: "audio-2",
      name: "No Parent.flac",
      mimeType: "audio/flac",
    });
    expect(hit?.parentId).toBe("");
  });

  it("omits size and modifiedTime when the row has none", () => {
    const hit = driveRowToSearchHit({
      id: "audio-3",
      name: "Plain.wav",
      mimeType: "audio/wav",
      parents: [],
    });
    expect(hit).not.toBeNull();
    expect(hit).not.toHaveProperty("size");
    expect(hit).not.toHaveProperty("modifiedTime");
    expect(hit?.parentId).toBe("");
  });
});
