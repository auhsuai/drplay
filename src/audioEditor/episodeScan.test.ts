// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import {
  DEFAULT_EPISODE_PATTERN,
  extractEpisodeNumber,
  groupEpisodes,
  loadEpisodeCache,
  saveEpisodeCache,
  scanEpisodes,
  type EpisodeDriveFile,
} from "./episodeScan";

function file(name: string, id = name): EpisodeDriveFile {
  return {
    id,
    name,
    mimeType: "audio/flac",
    sizeBytes: 1000,
    md5: `md5-${id}`,
    modifiedTime: "2026-01-01T00:00:00Z",
  };
}

describe("episode number extraction", () => {
  it("defaults to the last digit run before the extension", () => {
    expect(DEFAULT_EPISODE_PATTERN).toBe("(\\d+)(?!.*\\d)");
    expect(extractEpisodeNumber("271.flac")).toBe(271);
    expect(extractEpisodeNumber("ep_271_dub.mp3")).toBe(271);
    expect(extractEpisodeNumber("show 2024 ep 15 final.wav")).toBe(15);
    expect(extractEpisodeNumber("no-number.flac")).toBeNull();
  });

  it("honors a custom regex capture group and falls back on invalid regex", () => {
    expect(extractEpisodeNumber("EP-042_take.flac", "EP-(\\d+)")).toBe(42);
    expect(extractEpisodeNumber("271.flac", "((")).toBe(271);
    expect(extractEpisodeNumber("abc123.mp3", "xyz")).toBeNull();
  });
});

describe("episode grouping", () => {
  it("pairs source and dub by integer episode, source on top", () => {
    const result = groupEpisodes(
      [file("272.wav"), file("271.wav"), file("folder.wav", "f")],
      [file("271_dub.flac"), file("273_dub.flac")],
    );
    // folder mime is ignored in the caller; here numeric names still parse.
    expect(result.map((e) => e.episode)).toEqual([271, 272, 273]);
    const e271 = result.find((e) => e.episode === 271);
    expect(e271?.source?.name).toBe("271.wav");
    expect(e271?.dub?.name).toBe("271_dub.flac");
    expect(e271?.issues).toEqual([]);
    expect(result.find((e) => e.episode === 272)?.issues).toEqual([
      "missingDub",
    ]);
    expect(result.find((e) => e.episode === 273)?.issues).toEqual([
      "missingSource",
    ]);
  });

  it("marks duplicate episode numbers in one folder without picking one", () => {
    const result = groupEpisodes(
      [file("280.wav", "a"), file("280_final.wav", "b")],
      [file("280_dub.flac", "c")],
    );
    expect(result).toHaveLength(1);
    const row = result[0];
    expect(row?.issues).toContain("duplicateSource");
    expect(row?.source).toBeUndefined();
    expect(row?.dub?.name).toBe("280_dub.flac");
  });

  it("ignores files with no episode number or unsupported extension", () => {
    const result = groupEpisodes(
      [file("notes.txt"), file("cover.png"), file("12.wav")],
      [file("12_dub.wav")],
    );
    expect(result.map((e) => e.episode)).toEqual([12]);
  });
});

describe("episode scan cache and progressive scan", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("round-trips cache per folder pair and invalidates on folder change", () => {
    const scan = {
      sourceFolderId: "src",
      dubFolderId: "dub",
      scannedAt: 12345,
      episodes: groupEpisodes([file("1.wav")], [file("1_dub.wav")]),
    };
    saveEpisodeCache(scan);
    expect(loadEpisodeCache("src", "dub")).toEqual(scan);
    expect(loadEpisodeCache("src", "other")).toBeNull();
  });

  it("scans both folders with injected lister and reports partial progress", async () => {
    const progress: number[] = [];
    const listFolder = vi.fn((folderId: string) => {
      if (folderId === "src") {
        return Promise.resolve([file("10.wav"), file("11.wav")]);
      }
      return Promise.resolve([file("10_dub.wav")]);
    });
    const result = await scanEpisodes({
      token: "tok",
      sourceFolderId: "src",
      dubFolderId: "dub",
      pattern: DEFAULT_EPISODE_PATTERN,
      listFolder,
      onProgress: () => {
        progress.push(1);
      },
    });
    expect(listFolder).toHaveBeenCalledTimes(2);
    expect(result.episodes.map((e) => e.episode)).toEqual([10, 11]);
    expect(result.scannedAt).toBeGreaterThan(0);
    expect(progress.length).toBe(2);
    expect(loadEpisodeCache("src", "dub")).toEqual(result);
  });

  it("fails clearly when folders are missing", async () => {
    await expect(
      scanEpisodes({
        token: "tok",
        sourceFolderId: "",
        dubFolderId: "dub",
        pattern: DEFAULT_EPISODE_PATTERN,
        listFolder: vi.fn(),
      }),
    ).rejects.toThrow(/folder/i);
  });
});
