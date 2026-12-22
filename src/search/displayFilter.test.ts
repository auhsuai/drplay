import { describe, expect, it } from "vitest";
import type { DriveFile, TelegramTrackRow } from "../db/db";
import type { DriveItem } from "../types";
import type { CachedMetadata } from "../utils/metadata";
import type { RootFolder } from "../utils/rootFolders";
import { telegramTopicFolderId } from "../utils/telegramTrackMapping";
import {
  buildDisplayFilterEvaluation,
  filterDriveItemsByDisplayFilter,
  isDisplayFilterActive,
  type DisplayFilterData,
} from "./displayFilter";
import { compileFilterInput, evaluateCompiledFilter } from "./filters";

const NOW = Date.UTC(2026, 5, 1);
const FOLDER_MIME = "application/vnd.google-apps.folder";
const ROOTS: readonly RootFolder[] = [
  { id: "root", name: "My Drive" },
  {
    id: "telegram--100",
    name: "TG Channel",
    source: "telegram",
    telegramPeerId: "-100",
    telegramForum: true,
  },
];

function file(
  id: string,
  name: string,
  opts: { parentId?: string; isFolder?: boolean } = {},
): DriveFile {
  const isFolder = opts.isFolder ?? false;
  return {
    id,
    name,
    mimeType: isFolder
      ? FOLDER_MIME
      : name.endsWith(".flac")
        ? "audio/flac"
        : "audio/mpeg",
    parentId: opts.parentId ?? "root",
    trashed: false,
    isFolder,
    modifiedTime: "2025-01-02T00:00:00.000Z",
    size: 1024,
    userEmail: "acc",
  };
}

const FILES: readonly DriveFile[] = [
  file("song.flac", "song.flac"),
  file("song.mp3", "song.mp3"),
  file("albumA", "albumA", { isFolder: true }),
  file("albumB", "albumB", { parentId: "albumA", isFolder: true }),
  file("deep.flac", "deep.flac", { parentId: "albumB" }),
  file("noMatch", "noMatch", { isFolder: true }),
  file("onlyMp3.mp3", "onlyMp3.mp3", { parentId: "noMatch" }),
  file("unloadedFolder", "unloadedFolder", { isFolder: true }),
];

const METADATA = new Map<string, CachedMetadata>([
  [
    "song.flac",
    {
      title: "Real Title",
      artist: "Artist A",
      album: "Album A",
      genre: "Rock",
      year: 2021,
      duration: 200,
      durationEstimated: false,
      bitrate: 960_000,
      bitDepth: 24,
      sampleRate: 96_000,
      pictureData: new Uint8Array([1, 2]),
      pictureDataFull: null,
      v: 5,
    },
  ],
]);

const TELEGRAM_TRACKS: readonly TelegramTrackRow[] = [
  {
    accountId: "acc",
    peerId: "-100",
    messageId: 1,
    title: "Good Track",
    performer: "TG Artist",
    durationSecs: 120,
    fileName: "good.flac",
    fileSize: 500,
    indexedAt: 1,
    topicId: 1,
  },
  {
    accountId: "acc",
    peerId: "-100",
    messageId: 2,
    title: "No Match",
    performer: "Other",
    durationSecs: 120,
    fileName: "bad.mp3",
    fileSize: 500,
    indexedAt: 1,
    topicId: 2,
  },
];

function makeData(): DisplayFilterData {
  return {
    accountId: "acc",
    roots: ROOTS,
    files: FILES,
    metadata: METADATA,
    playCounts: new Map([
      ["song.flac", 3],
      ["deep.flac", 1],
      ["telegram:-100:1", 2],
    ]),
    recentTracks: new Map([
      ["song.flac", NOW - 2 * 24 * 60 * 60 * 1000],
      ["telegram:-100:1", NOW - 24 * 60 * 60 * 1000],
    ]),
    telegramTracks: TELEGRAM_TRACKS,
  };
}

function driveItemFromFile(f: DriveFile): DriveItem {
  return {
    id: f.id,
    title: f.name.replace(/\.[^.]+$/, ""),
    isFolder: f.isFolder,
    parentId: f.parentId,
    size: f.size,
    modifiedTime: f.modifiedTime,
  };
}

function evaluate(query: string, language: "en" | "vi" = "en") {
  const compiled = compileFilterInput(query, { language });
  const evaluation = buildDisplayFilterEvaluation(makeData(), compiled, {
    currentFolderId: "root",
    nowMs: NOW,
  });
  return { compiled, evaluation };
}

function filteredFileIds(query: string): string[] {
  const { evaluation } = evaluate(query);
  const items = FILES.filter((f) => !f.isFolder).map(driveItemFromFile);
  return filterDriveItemsByDisplayFilter(items, evaluation).map((i) => i.id);
}

function filteredRootIds(query: string): string[] {
  const { evaluation } = evaluate(query);
  const items = FILES.filter((f) => f.parentId === "root").map(
    driveItemFromFile,
  );
  return filterDriveItemsByDisplayFilter(items, evaluation).map((i) => i.id);
}

describe("display filter evaluation (pure)", () => {
  it("hides non-matching files, keeps ancestor folders multi-level, and hides loaded folders without a match", () => {
    const ids = filteredRootIds("type:flac");
    expect(ids).toContain("song.flac");
    expect(ids).not.toContain("song.mp3");
    // Multi-level ancestors of deep.flac stay so the path remains reachable.
    expect(ids).toContain("albumA");
    // noMatch has only a loaded non-matching child -> hidden.
    expect(ids).not.toContain("noMatch");
    // Unloaded leaf folder (no loaded children) is kept conservatively.
    expect(ids).toContain("unloadedFolder");
  });

  it("keeps intermediate matched folders even when the filter selects no files at that level", () => {
    const { evaluation } = evaluate("type:flac");
    expect(evaluation.retainedDriveFolderIds.has("albumA")).toBe(true);
    expect(evaluation.retainedDriveFolderIds.has("albumB")).toBe(true);
    expect(evaluation.retainedDriveFolderIds.has("noMatch")).toBe(false);
    const albumItems = FILES.filter(
      (f) => f.parentId === "albumA" || f.id === "albumB",
    ).map(driveItemFromFile);
    const kept = filterDriveItemsByDisplayFilter(albumItems, evaluation).map(
      (i) => i.id,
    );
    expect(kept).toContain("albumB");
  });

  it("keeps a folder that matches the filter itself (type:folder)", () => {
    const ids = filteredRootIds("type:folder");
    expect(ids).toContain("noMatch");
    expect(ids).toContain("unloadedFolder");
    expect(ids).not.toContain("song.flac");
  });

  it("uses metadata fields from cached rows (artist/album/year/bitrate/quality/cover/duration)", () => {
    expect(filteredFileIds("artist:Artist")).toEqual(["song.flac"]);
    expect(filteredFileIds('album:"Album A"')).toEqual(["song.flac"]);
    expect(filteredFileIds("year:2021")).toEqual(["song.flac"]);
    expect(filteredFileIds("bitrate:>=900")).toEqual(["song.flac"]);
    expect(filteredFileIds("quality:hires")).toEqual(["song.flac"]);
    expect(filteredFileIds("cover:true")).toEqual(["song.flac"]);
    expect(filteredFileIds("duration:>3:00")).toEqual(["song.flac"]);
  });

  it("uses play history from playCounts/recentTracks and unknown for unsupported fields", () => {
    expect(filteredFileIds("plays:>=3")).toEqual(["song.flac"]);
    expect(filteredFileIds("watched:true")).toEqual(["song.flac", "deep.flac"]);
    expect(filteredFileIds("recent:7")).toEqual(["song.flac"]);
    // addedAt is unknown when Drive createdTime is absent -> explicit date matches nothing.
    expect(filteredFileIds("added:2026-01-01")).toEqual([]);
    // Explicit unknown values select files without metadata.
    expect(filteredFileIds("year:unknown")).toEqual([
      "song.mp3",
      "deep.flac",
      "onlyMp3.mp3",
    ]);
  });

  it("filters enriched codec/resolution/subtitle/added metadata symmetrically", () => {
    const data = makeData();
    const meta = data.metadata.get("song.flac");
    if (meta !== undefined) {
      meta.codec = "flac";
      meta.videoWidth = 1920;
      meta.videoHeight = 1080;
      meta.hasSubtitle = true;
    }
    const files = FILES.map((f) =>
      f.id === "song.flac"
        ? { ...f, createdTime: "2024-06-07T00:00:00.000Z" }
        : f,
    );
    const evaluateWith = (query: string) => {
      const compiled = compileFilterInput(query, { language: "en" });
      const evaluation = buildDisplayFilterEvaluation(
        { ...data, files, metadata: data.metadata },
        compiled,
        { currentFolderId: "root", nowMs: NOW },
      );
      return files
        .filter((f) => !f.isFolder)
        .map(driveItemFromFile)
        .filter(
          (item) =>
            filterDriveItemsByDisplayFilter([item], evaluation).length > 0,
        )
        .map((item) => item.id);
    };
    expect(evaluateWith("codec:flac")).toEqual(["song.flac"]);
    expect(evaluateWith("resolution:1080p")).toEqual(["song.flac"]);
    expect(evaluateWith("subtitle:true")).toEqual(["song.flac"]);
    expect(evaluateWith("added:2024-06-07")).toEqual(["song.flac"]);
    expect(evaluateWith("subtitle:unknown")).not.toContain("song.flac");
  });

  it("applies cached metadata to Telegram rows in the display filter", () => {
    const data = makeData();
    const nextMetadata = new Map(data.metadata);
    nextMetadata.set("-100:1", {
      title: "TG Cached",
      artist: "TG Artist",
      duration: 120,
      durationEstimated: false,
      codec: "flac",
      bitrate: 960000,
      bitDepth: 24,
      sampleRate: 96000,
      pictureData: null,
      pictureDataFull: null,
      v: 8,
    });
    const compiled = compileFilterInput("quality:hires codec:flac", {
      language: "en",
    });
    const evaluation = buildDisplayFilterEvaluation(
      { ...data, metadata: nextMetadata },
      compiled,
      { currentFolderId: "telegram--100", nowMs: NOW },
    );
    expect([...evaluation.matchedTelegramIds]).toEqual(["-100:1"]);
  });

  it("ignores invalid conditions while applying valid ones and exposes errors", () => {
    const { compiled, evaluation } = evaluate("bogus:1 type:flac");
    expect(compiled.errors.length).toBeGreaterThan(0);
    expect(compiled.conditions).toHaveLength(1);
    expect(isDisplayFilterActive(compiled)).toBe(true);
    const items = FILES.filter((f) => f.parentId === "root").map(
      driveItemFromFile,
    );
    const kept = filterDriveItemsByDisplayFilter(items, evaluation).map(
      (i) => i.id,
    );
    expect(kept).toContain("song.flac");
    expect(kept).not.toContain("song.mp3");
  });

  it("is inactive when only invalid conditions or an empty query exist", () => {
    const invalid = compileFilterInput("bogus:1", { language: "en" });
    expect(isDisplayFilterActive(invalid)).toBe(false);
    const empty = compileFilterInput("", { language: "en" });
    expect(isDisplayFilterActive(empty)).toBe(false);
    const { evaluation } = evaluate("");
    const items = FILES.map(driveItemFromFile);
    expect(
      filterDriveItemsByDisplayFilter(items, evaluation).map((i) => i.id),
    ).toEqual(FILES.map((f) => f.id));
  });

  it("honors language aliases: vi-only aliases are invalid in en and valid in vi", () => {
    const en = evaluate("loai:flac", "en");
    expect(en.compiled.conditions).toHaveLength(0);
    expect(en.compiled.errors.length).toBeGreaterThan(0);
    expect(filteredFileIds("loai:flac")).toEqual([
      "song.flac",
      "song.mp3",
      "deep.flac",
      "onlyMp3.mp3",
    ]);

    const vi = evaluate("loai:flac", "vi");
    expect(vi.compiled.errors).toHaveLength(0);
    expect(vi.compiled.conditions).toHaveLength(1);
    const items = FILES.filter((f) => !f.isFolder).map(driveItemFromFile);
    expect(
      filterDriveItemsByDisplayFilter(items, vi.evaluation).map((i) => i.id),
    ).toEqual(["song.flac", "deep.flac"]);
  });

  it("uses the shared evaluator directly on unknown-valued items", () => {
    const { compiled, evaluation } = evaluate("year:unknown");
    const item = evaluation.driveItems.get("song.mp3");
    expect(item).toBeDefined();
    if (item === undefined) return;
    expect(evaluateCompiledFilter(compiled, item, { nowMs: NOW }).matched).toBe(
      true,
    );
  });

  it("filters modified dates on Drive and Telegram while added stays unknown", () => {
    const data = makeData();
    const firstTelegram = TELEGRAM_TRACKS[0];
    const secondTelegram = TELEGRAM_TRACKS[1];
    if (firstTelegram === undefined || secondTelegram === undefined) {
      throw new Error("missing telegram rows");
    }
    const telegramTracks = [
      { ...firstTelegram, modifiedTime: "2025-01-02T00:00:00.000Z" },
      secondTelegram,
    ];
    const compiled = compileFilterInput("modified:2025-01-02", {
      language: "en",
    });
    const evaluation = buildDisplayFilterEvaluation(
      { ...data, telegramTracks },
      compiled,
      { currentFolderId: "root", nowMs: NOW },
    );
    const drive = evaluation.driveItems.get("song.mp3");
    const tg = evaluation.telegramItems.get("-100:1");
    expect(drive?.modifiedAt).toBe("2025-01-02T00:00:00.000Z");
    expect(tg?.modifiedAt).toBe("2025-01-02T00:00:00.000Z");
    if (drive === undefined || tg === undefined) throw new Error("missing");
    expect(
      evaluateCompiledFilter(compiled, drive, { nowMs: NOW }).matched,
    ).toBe(true);
    expect(evaluateCompiledFilter(compiled, tg, { nowMs: NOW }).matched).toBe(
      true,
    );
    const added = compileFilterInput("added:unknown", { language: "en" });
    expect(evaluateCompiledFilter(added, drive, { nowMs: NOW }).matched).toBe(
      true,
    );
    expect(evaluateCompiledFilter(added, tg, { nowMs: NOW }).matched).toBe(
      true,
    );
  });

  it("keeps known false/zero distinct from unknown and matches explicit unknown on both sources", () => {
    const data = makeData();
    const metaWithNoCover: NonNullable<ReturnType<typeof METADATA.get>> = {
      title: "Mp3",
      artist: "Known Artist",
      duration: 100,
      durationEstimated: false,
      pictureData: null,
      pictureDataFull: null,
      v: 5,
    };
    const metadata = new Map(data.metadata);
    metadata.set("song.mp3", metaWithNoCover);
    const firstTelegram = TELEGRAM_TRACKS[0];
    const secondTelegram = TELEGRAM_TRACKS[1];
    if (firstTelegram === undefined || secondTelegram === undefined) {
      throw new Error("missing telegram rows");
    }
    const telegram = [{ ...firstTelegram, performer: "" }, secondTelegram];
    const augmented: DisplayFilterData = {
      ...data,
      metadata,
      telegramTracks: telegram,
    };
    const compile = (query: string) =>
      compileFilterInput(query, { language: "en" });
    const evaluation = buildDisplayFilterEvaluation(
      augmented,
      compile("artist:unknown"),
      { currentFolderId: "root", nowMs: NOW },
    );
    const driveUnknown = evaluation.driveItems.get("song.flac");
    const driveKnown = evaluation.driveItems.get("song.mp3");
    const tgUnknown = evaluation.telegramItems.get("-100:1");
    const tgKnown = evaluation.telegramItems.get("-100:2");
    if (
      driveUnknown === undefined ||
      driveKnown === undefined ||
      tgUnknown === undefined ||
      tgKnown === undefined
    ) {
      throw new Error("missing items");
    }
    expect(
      evaluateCompiledFilter(compile("artist:unknown"), driveUnknown, {
        nowMs: NOW,
      }).matched,
    ).toBe(false);
    expect(
      evaluateCompiledFilter(compile("artist:unknown"), driveKnown, {
        nowMs: NOW,
      }).matched,
    ).toBe(false);
    expect(
      evaluateCompiledFilter(compile("artist:unknown"), tgUnknown, {
        nowMs: NOW,
      }).matched,
    ).toBe(true);
    expect(
      evaluateCompiledFilter(compile("artist:unknown"), tgKnown, {
        nowMs: NOW,
      }).matched,
    ).toBe(false);
    // A known false cover is not unknown; no-metadata files stay unknown.
    expect(
      evaluateCompiledFilter(compile("cover:unknown"), driveKnown, {
        nowMs: NOW,
      }).matched,
    ).toBe(false);
    expect(
      evaluateCompiledFilter(compile("cover:false"), driveKnown, {
        nowMs: NOW,
      }).matched,
    ).toBe(true);
    expect(
      evaluateCompiledFilter(compile("cover:unknown"), driveUnknown, {
        nowMs: NOW,
      }).matched,
    ).toBe(false);
    expect(
      evaluateCompiledFilter(compile("plays:unknown"), driveUnknown, {
        nowMs: NOW,
      }).matched,
    ).toBe(false);
    expect(
      evaluateCompiledFilter(compile("plays:0"), driveKnown, {
        nowMs: NOW,
      }).matched,
    ).toBe(true);
    expect(
      evaluateCompiledFilter(compile("watched:false"), tgKnown, {
        nowMs: NOW,
      }).matched,
    ).toBe(true);
    expect(
      evaluateCompiledFilter(compile("watched:unknown"), tgKnown, {
        nowMs: NOW,
      }).matched,
    ).toBe(false);
  });
});

describe("display filter on Telegram listing", () => {
  it("filters Telegram tracks and retains matching forum topics while conservatively keeping unloaded topics", () => {
    const { evaluation } = evaluate("type:flac");
    const items: DriveItem[] = [
      {
        id: "-100:1",
        title: "Good Track",
        isFolder: false,
        sourceKind: "telegram",
        trackInfo: {
          id: "-100:1",
          title: "Good Track",
          artist: "TG Artist",
          streamUrl: "",
          source: "telegram",
          originalName: "good.flac",
        },
      },
      {
        id: "-100:2",
        title: "No Match",
        isFolder: false,
        sourceKind: "telegram",
        trackInfo: {
          id: "-100:2",
          title: "No Match",
          artist: "Other",
          streamUrl: "",
          source: "telegram",
          originalName: "bad.mp3",
        },
      },
      {
        id: telegramTopicFolderId("-100", 1),
        title: "Topic 1",
        isFolder: true,
        sourceKind: "telegram",
      },
      {
        id: telegramTopicFolderId("-100", 2),
        title: "Topic 2",
        isFolder: true,
        sourceKind: "telegram",
      },
      {
        id: telegramTopicFolderId("-100", 3),
        title: "Unloaded Topic",
        isFolder: true,
        sourceKind: "telegram",
      },
      {
        id: "telegram--100",
        title: "TG Channel",
        isFolder: true,
        sourceKind: "telegram",
      },
    ];
    const kept = filterDriveItemsByDisplayFilter(items, evaluation).map(
      (i) => i.id,
    );
    expect(kept).toContain("-100:1");
    expect(kept).not.toContain("-100:2");
    expect(kept).toContain(telegramTopicFolderId("-100", 1));
    expect(kept).not.toContain(telegramTopicFolderId("-100", 2));
    expect(kept).toContain(telegramTopicFolderId("-100", 3));
    expect(kept).toContain("telegram--100");
  });

  it("matches Telegram history (plays/watched/recent) from prefixed keys", () => {
    const { evaluation } = evaluate("plays:>=2");
    const items: DriveItem[] = [
      {
        id: "-100:1",
        title: "Good Track",
        isFolder: false,
        sourceKind: "telegram",
        trackInfo: {
          id: "-100:1",
          title: "Good Track",
          artist: "TG Artist",
          streamUrl: "",
          source: "telegram",
          originalName: "good.flac",
        },
      },
      {
        id: "-100:2",
        title: "No Match",
        isFolder: false,
        sourceKind: "telegram",
        trackInfo: {
          id: "-100:2",
          title: "No Match",
          artist: "Other",
          streamUrl: "",
          source: "telegram",
          originalName: "bad.mp3",
        },
      },
    ];
    const kept = filterDriveItemsByDisplayFilter(items, evaluation).map(
      (i) => i.id,
    );
    expect(kept).toEqual(["-100:1"]);
  });
});
