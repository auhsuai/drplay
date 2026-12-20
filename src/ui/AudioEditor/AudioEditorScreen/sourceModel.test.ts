import { describe, expect, it } from "vitest";
import { createEdl } from "../../../audioEditor/edl";
import type { OpenSourceInfo } from "../../../audioEditor/native";
import {
  driveSourceCheckError,
  headerChunksFor,
  isSignalAborted,
  sourceRefsForEdl,
  toSourceMeta,
  toSourceRuntime,
} from "./sourceModel";

function edlWithSources(
  clips: Array<{ sourceId?: string }>,
): ReturnType<typeof createEdl> {
  return createEdl({
    sampleRate: 48000,
    tracks: [
      { id: "t1", name: "Track 1", volumeDb: 0, muted: false, solo: false },
    ],
    clips: clips.map((clip, index) => ({
      id: `clip-${String(index)}`,
      name: `clip ${String(index)}`,
      sourceName: "src.flac",
      trackId: "t1",
      startFrame: BigInt(index * 1000),
      durationFrames: 1000n,
      offsetFrames: 0n,
      ...clip,
    })),
  });
}

describe("sourceModel", () => {
  it("maps EpisodeDriveFile to SourceMeta", () => {
    expect(
      toSourceMeta({
        id: "file-1",
        name: "271.flac",
        mimeType: "audio/flac",
        sizeBytes: 2048,
        md5: "abc",
      }),
    ).toEqual({
      fileId: "file-1",
      name: "271.flac",
      sizeBytes: 2048,
      md5: "abc",
    });
  });

  it("reports the AbortSignal state", () => {
    const controller = new AbortController();
    expect(isSignalAborted(controller.signal)).toBe(false);
    controller.abort();
    expect(isSignalAborted(controller.signal)).toBe(true);
  });

  it.each([
    ["271.flac", 3, [0]],
    ["271.mp3", 3, [0]],
    ["clip.m4a", 1, [0]],
    ["clip.m4a", 4, [0, 3]],
    ["clip.mp4", 3, [0, 2]],
    ["CLIP.M4A", 2, [0, 1]],
  ])("headerChunksFor(%s, %i) returns %j", (name, chunkCount, expected) => {
    expect(headerChunksFor(name, chunkCount)).toEqual(expected);
  });

  it("counts only sourced clips and sorts refs by source id", () => {
    const edl = edlWithSources([
      { sourceId: "dup-272" },
      { sourceId: "src-271" },
      { sourceId: "dup-272" },
      {},
      { sourceId: "a-100" },
    ]);
    expect(sourceRefsForEdl(edl)).toEqual([
      { sourceId: "a-100", count: 1 },
      { sourceId: "dup-272", count: 2 },
      { sourceId: "src-271", count: 1 },
    ]);
  });

  it("projects open sources into runtime display info", () => {
    const info = (sourceId: string, sampleRate: number): OpenSourceInfo => ({
      sourceId,
      format: "flac",
      channels: 2,
      sampleRate,
      bitDepth: 24,
      durationFrames: 144000,
      sizeBytes: 2048,
      md5: "abc",
      seekAnchors: 1,
      peaksCached: false,
    });
    expect(
      toSourceRuntime({
        "src-271": info("src-271", 48000),
        "dub-271": info("dub-271", 44100),
      }),
    ).toEqual({
      "src-271": { sampleRate: 48000, durationFrames: 144000, channels: 2 },
      "dub-271": { sampleRate: 44100, durationFrames: 144000, channels: 2 },
    });
  });

  it("maps Drive source check statuses to errors", () => {
    expect(driveSourceCheckError("271.flac", { status: "ok" })).toBeNull();
    expect(driveSourceCheckError("271.flac", { status: "missing" })).toBe(
      "271.flac was deleted on Drive",
    );
    expect(
      driveSourceCheckError("271.flac", {
        status: "changed",
        currentMd5: "x",
        currentSize: 1,
      }),
    ).toBe("271.flac changed on Drive");
    expect(
      driveSourceCheckError("271.flac", {
        status: "unverified",
        reason: "auth",
        message: "Google Drive sign-in expired",
      }),
    ).toBe("271.flac: Google Drive sign-in expired");
  });
});
