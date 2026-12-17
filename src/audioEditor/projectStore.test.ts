import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEdl } from "./edl";
import type { AudioFormatInfo, Edl } from "./edl";
import { TRACK_COLOR_PALETTE } from "./trackColors";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args) as Promise<unknown>,
}));

import {
  PROJECT_SCHEMA_VERSION,
  ProjectStoreError,
  checkSourceOnDrive,
  createProjectDocument,
  loadProjectDocument,
  parseProjectDocument,
  projectDocumentToState,
  saveProjectDocument,
  type ProjectDocument,
  type ProjectSourceMeta,
} from "./projectStore";

const SR = 48000;

function fmt(patch: Partial<AudioFormatInfo> = {}): AudioFormatInfo {
  return {
    format: "flac",
    channels: 2,
    sampleRate: 44100,
    bitDepth: 24,
    durationFrames: 44100n * 3n,
    sizeBytes: 1234,
    md5: "ABC123",
    ...patch,
  };
}

function sampleEdl(): Edl {
  return {
    sampleRate: SR,
    selectedTrackId: "t1",
    selectedClipIds: ["c1", "c2"],
    tracks: [
      {
        id: "t1",
        name: "Voice",
        volumeDb: -3,
        muted: false,
        solo: true,
        color: TRACK_COLOR_PALETTE[0],
        format: fmt(),
      },
      {
        id: "t2",
        name: "Dub",
        volumeDb: 1.5,
        muted: true,
        solo: false,
        color: TRACK_COLOR_PALETTE[1],
        format: fmt({ format: "mp3", channels: 1, bitDepth: null }),
      },
    ],
    clips: [
      {
        id: "c1",
        name: "Voice",
        sourceName: "271.flac",
        sourceId: "src-271",
        trackId: "t1",
        color: TRACK_COLOR_PALETTE[0],
        startFrame: 1000n,
        durationFrames: 24000n,
        offsetFrames: 500n,
        stretch: 1.25,
        pitchSemitones: -2.5,
        formantCompensation: true,
        sourceFormat: fmt(),
      },
      {
        id: "c2",
        name: "Dub",
        sourceName: "271_dub.mp3",
        sourceId: "dub-271",
        trackId: "t2",
        color: TRACK_COLOR_PALETTE[1],
        startFrame: 0n,
        durationFrames: 48000n,
        offsetFrames: 0n,
        stretch: 0.8,
        pitchSemitones: 3,
        sourceFormat: fmt({
          format: "mp3",
          channels: 1,
          bitDepth: null,
          sizeBytes: 999,
          md5: "def456",
        }),
      },
    ],
  };
}

describe("project document serialization", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("round-trips EDL, format, stretch, pitch, formant, view and selection", () => {
    const edl = sampleEdl();
    const doc = createProjectDocument({
      savedAt: 123456,
      episode: 271,
      edl,
      view: { framesPerPixel: 600, viewStartFrame: 12000n },
      playheadFrame: 9876n,
      selection: {
        startFrame: 100n,
        endFrame: 200n,
        trackIds: ["t1"],
      },
    });
    expect(doc.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(doc.sources).toEqual([
      { id: "dub-271", name: "271_dub.mp3", sizeBytes: 999, md5: "def456" },
      { id: "src-271", name: "271.flac", sizeBytes: 1234, md5: "ABC123" },
    ]);
    const raw = JSON.stringify(doc);
    const parsed = parseProjectDocument(raw);
    const state = projectDocumentToState(parsed);
    expect(state.edl).toEqual(edl);
    expect(state.view).toEqual({ framesPerPixel: 600, viewStartFrame: 12000n });
    expect(state.playheadFrame).toBe(9876n);
    expect(state.selection).toEqual({
      startFrame: 100n,
      endFrame: 200n,
      trackIds: ["t1"],
    });
    expect(parsed.episode).toBe(271);
  });

  it("rejects corrupt or unsupported project files with a clear error", () => {
    expect(() => parseProjectDocument("{not json")).toThrow(ProjectStoreError);
    expect(() => parseProjectDocument("[]")).toThrow(/invalid/i);
    expect(() =>
      parseProjectDocument(
        JSON.stringify({ schemaVersion: 99, savedAt: 0, episode: null }),
      ),
    ).toThrow(/schema/i);
    const doc = createProjectDocument({
      savedAt: 1,
      episode: null,
      edl: sampleEdl(),
      view: { framesPerPixel: 600, viewStartFrame: 0n },
      playheadFrame: 0n,
      selection: null,
    });
    const broken = JSON.parse(JSON.stringify(doc)) as ProjectDocument;
    const firstClip = broken.edl.clips[0];
    if (!firstClip) throw new Error("missing clip");
    firstClip.trackId = "missing-track";
    expect(() => parseProjectDocument(JSON.stringify(broken))).toThrow(
      /track|invariant/i,
    );
  });

  it("round-trips track colors and fills legacy or invalid colors by track index", () => {
    const doc = createProjectDocument({
      savedAt: 1,
      episode: null,
      edl: sampleEdl(),
      view: { framesPerPixel: 600, viewStartFrame: 0n },
      playheadFrame: 0n,
      selection: null,
    });
    expect(PROJECT_SCHEMA_VERSION).toBe(1);
    expect(doc.schemaVersion).toBe(1);
    expect(doc.edl.tracks.map((t) => t.color)).toEqual([
      TRACK_COLOR_PALETTE[0],
      TRACK_COLOR_PALETTE[1],
    ]);
    const parsed = parseProjectDocument(JSON.stringify(doc));
    expect(parsed.edl.tracks.map((t) => t.color)).toEqual([
      TRACK_COLOR_PALETTE[0],
      TRACK_COLOR_PALETTE[1],
    ]);
    expect(
      projectDocumentToState(parsed).edl.tracks.map((t) => t.color),
    ).toEqual([TRACK_COLOR_PALETTE[0], TRACK_COLOR_PALETTE[1]]);

    const legacy = JSON.parse(JSON.stringify(doc)) as {
      edl: { tracks: Array<Record<string, unknown>> };
    };
    const first = legacy.edl.tracks[0];
    const second = legacy.edl.tracks[1];
    if (!first || !second) throw new Error("missing legacy tracks");
    delete first.color;
    delete second.color;
    const legacyParsed = parseProjectDocument(JSON.stringify(legacy));
    expect(legacyParsed.edl.tracks.map((t) => t.color)).toEqual([
      TRACK_COLOR_PALETTE[0],
      TRACK_COLOR_PALETTE[1],
    ]);
    expect(
      projectDocumentToState(legacyParsed).edl.tracks.map((t) => t.color),
    ).toEqual([TRACK_COLOR_PALETTE[0], TRACK_COLOR_PALETTE[1]]);
    expect(
      projectDocumentToState(
        legacy as unknown as ProjectDocument,
      ).edl.tracks.map((t) => t.color),
    ).toEqual([TRACK_COLOR_PALETTE[0], TRACK_COLOR_PALETTE[1]]);

    first.color = "#A1b2C3";
    second.color = "red";
    const repaired = parseProjectDocument(JSON.stringify(legacy));
    expect(repaired.edl.tracks.map((t) => t.color)).toEqual([
      "#A1b2C3",
      TRACK_COLOR_PALETTE[1],
    ]);
  });

  it("assigns legacy missing colors by track order and wraps after 7 tracks", () => {
    const edl = createEdl({
      sampleRate: SR,
      tracks: Array.from({ length: 9 }, (_, i) => ({
        id: `t${String(i)}`,
        name: `t${String(i)}`,
        volumeDb: 0,
        muted: false,
        solo: false,
      })),
    });
    const doc = createProjectDocument({
      savedAt: 1,
      episode: null,
      edl,
      view: { framesPerPixel: 600, viewStartFrame: 0n },
      playheadFrame: 0n,
      selection: null,
    });
    const legacy = JSON.parse(JSON.stringify(doc)) as {
      edl: { tracks: Array<Record<string, unknown>> };
    };
    for (const track of legacy.edl.tracks) delete track.color;
    const parsed = parseProjectDocument(JSON.stringify(legacy));
    const expected = Array.from(
      { length: 9 },
      (_, i) => TRACK_COLOR_PALETTE[i % 7],
    );
    expect(parsed.edl.tracks.map((t) => t.color)).toEqual(expected);
    expect(
      projectDocumentToState(parsed).edl.tracks.map((t) => t.color),
    ).toEqual(expected);
  });

  it("round-trips clip source colors across tracks and preserves custom hex exactly", () => {
    const edl = sampleEdl();
    edl.clips = edl.clips.map((clip, index) => ({
      ...clip,
      color: index === 0 ? TRACK_COLOR_PALETTE[4] : "#A1B2C3",
    }));
    const doc = createProjectDocument({
      savedAt: 1,
      episode: null,
      edl,
      view: { framesPerPixel: 600, viewStartFrame: 0n },
      playheadFrame: 0n,
      selection: null,
    });
    expect(doc.schemaVersion).toBe(1);
    expect(doc.edl.clips.map((c) => c.color)).toEqual([
      TRACK_COLOR_PALETTE[4],
      "#A1B2C3",
    ]);
    const parsed = parseProjectDocument(JSON.stringify(doc));
    expect(parsed.edl.clips.map((c) => c.color)).toEqual([
      TRACK_COLOR_PALETTE[4],
      "#A1B2C3",
    ]);
    const state = projectDocumentToState(parsed);
    expect(state.edl.clips.map((c) => c.color)).toEqual([
      TRACK_COLOR_PALETTE[4],
      "#A1B2C3",
    ]);
  });

  it("fills missing or invalid legacy clip colors from the owner track color", () => {
    const doc = createProjectDocument({
      savedAt: 1,
      episode: null,
      edl: sampleEdl(),
      view: { framesPerPixel: 600, viewStartFrame: 0n },
      playheadFrame: 0n,
      selection: null,
    });
    const legacy = JSON.parse(JSON.stringify(doc)) as {
      edl: {
        tracks: Array<Record<string, unknown>>;
        clips: Array<Record<string, unknown>>;
      };
    };
    const firstClip = legacy.edl.clips[0];
    const secondClip = legacy.edl.clips[1];
    if (!firstClip || !secondClip) throw new Error("missing clips");
    delete firstClip.color;
    secondClip.color = "not-a-color";

    const parsed = parseProjectDocument(JSON.stringify(legacy));
    expect(parsed.edl.clips.map((c) => c.color)).toEqual([
      TRACK_COLOR_PALETTE[0],
      TRACK_COLOR_PALETTE[1],
    ]);
    expect(
      projectDocumentToState(parsed).edl.clips.map((c) => c.color),
    ).toEqual([TRACK_COLOR_PALETTE[0], TRACK_COLOR_PALETTE[1]]);
    expect(
      projectDocumentToState(
        legacy as unknown as ProjectDocument,
      ).edl.clips.map((c) => c.color),
    ).toEqual([TRACK_COLOR_PALETTE[0], TRACK_COLOR_PALETTE[1]]);

    // Even if legacy track colors are also absent, clips inherit the track's
    // resolved palette color (not the clip's own index).
    for (const track of legacy.edl.tracks) delete track.color;
    const parsedNoTrackColor = parseProjectDocument(JSON.stringify(legacy));
    expect(parsedNoTrackColor.edl.clips.map((c) => c.color)).toEqual([
      TRACK_COLOR_PALETTE[0],
      TRACK_COLOR_PALETTE[1],
    ]);
  });

  it("drops dangling selection ids on restore (selection-safe)", () => {
    const doc = createProjectDocument({
      savedAt: 1,
      episode: null,
      edl: sampleEdl(),
      view: { framesPerPixel: 600, viewStartFrame: 0n },
      playheadFrame: 0n,
      selection: {
        startFrame: 10n,
        endFrame: 20n,
        trackIds: ["gone", "t2"],
      },
    });
    const broken = JSON.parse(JSON.stringify(doc)) as ProjectDocument;
    broken.edl.selectedClipIds = ["c1", "gone"];
    broken.edl.selectedTrackId = "gone";
    const state = projectDocumentToState(
      parseProjectDocument(JSON.stringify(broken)),
    );
    expect(state.edl.selectedClipIds).toEqual(["c1"]);
    expect(state.edl.selectedTrackId).toBe("t1");
    expect(state.selection).toEqual({
      startFrame: 10n,
      endFrame: 20n,
      trackIds: ["t2"],
    });
  });

  it("normalizes legacy mute+solo tracks to mute-only on parse and restore", async () => {
    const doc = createProjectDocument({
      savedAt: 1,
      episode: null,
      edl: sampleEdl(),
      view: { framesPerPixel: 600, viewStartFrame: 0n },
      playheadFrame: 0n,
      selection: null,
    });
    const legacy = JSON.parse(JSON.stringify(doc)) as ProjectDocument;
    const legacyTrack = legacy.edl.tracks[0];
    if (!legacyTrack) throw new Error("missing track");
    legacyTrack.muted = true;
    legacyTrack.solo = true;
    legacyTrack.volumeDb = -7;
    const raw = JSON.stringify(legacy);

    const parsed = parseProjectDocument(raw);
    expect(parsed.edl.tracks[0]).toMatchObject({
      muted: true,
      solo: false,
      volumeDb: -7,
    });
    expect(parsed.edl.tracks[1]).toMatchObject({ muted: true, solo: false });
    expect(parsed.edl.tracks[0]?.format).toMatchObject({ md5: "ABC123" });

    const state = projectDocumentToState(parsed);
    expect(state.edl.tracks[0]).toMatchObject({
      muted: true,
      solo: false,
      volumeDb: -7,
    });
    expect(state.edl.clips).toHaveLength(2);
    expect(state.edl.clips[0]?.stretch).toBe(1.25);

    // Direct conversion of an unnormalized legacy document also normalizes.
    const direct = projectDocumentToState(legacy);
    expect(direct.edl.tracks[0]).toMatchObject({ muted: true, solo: false });
    expect(direct.edl.tracks[0]?.volumeDb).toBe(-7);

    invokeMock.mockResolvedValueOnce({
      content: raw,
      source: "main",
      recovered: false,
      mainCorrupted: false,
      error: null,
    });
    const mainLoaded = await loadProjectDocument();
    expect(mainLoaded.status).toBe("loaded");
    if (mainLoaded.status === "loaded") {
      expect(mainLoaded.doc.edl.tracks[0]).toMatchObject({
        muted: true,
        solo: false,
      });
      expect(
        projectDocumentToState(mainLoaded.doc).edl.tracks[0],
      ).toMatchObject({ muted: true, solo: false });
    }

    invokeMock.mockResolvedValueOnce({
      content: raw,
      source: "backup",
      recovered: true,
      mainCorrupted: true,
      error: "primary project file was corrupt; loaded backup",
    });
    const backupLoaded = await loadProjectDocument();
    expect(backupLoaded.status).toBe("loaded");
    if (backupLoaded.status === "loaded") {
      expect(backupLoaded.doc.edl.tracks[0]).toMatchObject({
        muted: true,
        solo: false,
      });
      expect(
        projectDocumentToState(backupLoaded.doc).edl.tracks[0],
      ).toMatchObject({ muted: true, solo: false });
    }
  });

  it("saves and loads through backend commands and reports backup recovery", async () => {
    const doc = createProjectDocument({
      savedAt: 5,
      episode: null,
      edl: sampleEdl(),
      view: { framesPerPixel: 600, viewStartFrame: 0n },
      playheadFrame: 0n,
      selection: null,
    });
    invokeMock.mockResolvedValueOnce(undefined);
    await saveProjectDocument(doc);
    expect(invokeMock).toHaveBeenCalledWith("audio_editor_save_project", {
      projectJson: JSON.stringify(doc),
    });

    invokeMock.mockResolvedValueOnce({
      content: JSON.stringify(doc),
      source: "backup",
      recovered: true,
      mainCorrupted: true,
      error: "project_corrupt",
    });
    const loaded = await loadProjectDocument();
    expect(invokeMock).toHaveBeenLastCalledWith("audio_editor_load_project");
    expect(loaded).toMatchObject({
      status: "loaded",
      recoveredFromBackup: true,
      mainCorrupted: true,
    });
    if (loaded.status === "loaded") {
      expect(loaded.doc.edl.clips[0]?.stretch).toBe(1.25);
    }

    invokeMock.mockResolvedValueOnce({
      content: null,
      source: "none",
      recovered: false,
      mainCorrupted: false,
      error: null,
    });
    await expect(loadProjectDocument()).resolves.toEqual({ status: "none" });

    invokeMock.mockResolvedValueOnce({
      content: "{broken",
      source: "main",
      recovered: false,
      mainCorrupted: false,
      error: null,
    });
    await expect(loadProjectDocument()).rejects.toThrow(ProjectStoreError);
  });
});

describe("restore source validation against Drive", () => {
  const saved: ProjectSourceMeta = {
    id: "file-1",
    name: "271.flac",
    sizeBytes: 1234,
    md5: "abc123",
  };

  function response(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status });
  }

  it("accepts an unchanged Drive file (id + md5 + size)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      response(200, {
        id: "file-1",
        name: "271.flac",
        size: "1234",
        md5Checksum: "ABC123",
      }),
    );
    await expect(checkSourceOnDrive(saved, "tok", fetchImpl)).resolves.toEqual({
      status: "ok",
    });
    const url = fetchImpl.mock.calls[0]?.[0] as string;
    expect(url).toContain("files/file-1");
    expect(url).toContain("md5Checksum");
  });

  it("reports a changed md5 or size instead of using the old cached copy", async () => {
    const changedMd5 = vi.fn().mockResolvedValue(
      response(200, {
        id: "file-1",
        name: "271.flac",
        size: "1234",
        md5Checksum: "zzz999",
      }),
    );
    await expect(checkSourceOnDrive(saved, "tok", changedMd5)).resolves.toEqual(
      { status: "changed", currentMd5: "zzz999", currentSize: 1234 },
    );
    const changedSize = vi.fn().mockResolvedValue(
      response(200, {
        id: "file-1",
        name: "271.flac",
        size: "9999",
        md5Checksum: "abc123",
      }),
    );
    await expect(
      checkSourceOnDrive(saved, "tok", changedSize),
    ).resolves.toEqual({
      status: "changed",
      currentMd5: "abc123",
      currentSize: 9999,
    });
  });

  it("reports deleted/trashed files and missing login/network clearly", async () => {
    const gone = vi.fn().mockResolvedValue(response(404, {}));
    await expect(checkSourceOnDrive(saved, "tok", gone)).resolves.toEqual({
      status: "missing",
    });
    const trashed = vi.fn().mockResolvedValue(
      response(200, {
        id: "file-1",
        name: "271.flac",
        size: "1234",
        md5Checksum: "abc123",
        trashed: true,
      }),
    );
    await expect(checkSourceOnDrive(saved, "tok", trashed)).resolves.toEqual({
      status: "missing",
    });
    await expect(checkSourceOnDrive(saved, null, gone)).resolves.toMatchObject({
      status: "unverified",
      reason: "no-token",
    });
    const offline = vi.fn().mockRejectedValue(new Error("network down"));
    await expect(
      checkSourceOnDrive(saved, "tok", offline),
    ).resolves.toMatchObject({ status: "unverified", reason: "network" });
  });
});
