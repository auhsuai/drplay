import { describe, expect, it } from "vitest";
import type { Edl } from "../../../audioEditor/edl";
import {
  drawClipLayer,
  drawPlayheadHandleLayer,
  drawPlayheadLayer,
  drawWaveformLayer,
  hitTestClipAt,
} from "./index";
import { type DrawOp, createRecordingContext, makeTrack, makeClip } from "./testUtils";

describe("selection and hit-test boundary branches (characterization)", () => {
  const threeTrackEdl = (): Edl => ({
    sampleRate: 48000,
    selectedTrackId: "t1",
    selectedClipIds: [],
    tracks: [
      makeTrack("t1", 0),
      makeTrack("t2", 1),
      makeTrack("t3", 2, { muted: true }),
    ],
    clips: [
      makeClip({ id: "a", name: "a", trackId: "t1", durationFrames: 200000n }),
      makeClip({
        id: "b",
        name: "b",
        trackId: "t1",
        startFrame: 250000n,
        durationFrames: 200000n,
      }),
      makeClip({ id: "c", name: "c", trackId: "t2", durationFrames: 200000n }),
      makeClip({ id: "d", name: "d", trackId: "t3", durationFrames: 200000n }),
    ],
  });

  function drawWaveWithSelection(
    selection: {
      startFrame: bigint;
      endFrame: bigint;
      trackIds?: readonly string[];
    } | null,
  ): DrawOp[] {
    const { ctx, ops } = createRecordingContext();
    drawWaveformLayer({
      ctx,
      width: 900,
      height: 288,
      edl: threeTrackEdl(),
      view: { framesPerPixel: 1000, viewStartFrame: 0n },
      trackHeight: 96,
      lanesTop: 0,
      sources: {},
      caches: { peaks: new Map(), pcm: new Map() },
      selection,
    });
    return ops;
  }

  it("treats missing or empty trackIds as all tracks and unknown trackIds as none", () => {
    for (const trackIds of [undefined, [] as const]) {
      const ops = drawWaveWithSelection({
        startFrame: 50000n,
        endFrame: 150000n,
        ...(trackIds === undefined ? {} : { trackIds }),
      });
      const overlays = ops.filter(
        (op) =>
          op.op === "fillRect" &&
          op.style === "#ffffff" &&
          Math.abs(op.alpha - 0.35) < 1e-9,
      );
      expect(overlays).toHaveLength(1);
      expect(overlays[0]).toMatchObject({ x: 50, y: 0, w: 100, h: 288 });
    }
    const none = drawWaveWithSelection({
      startFrame: 50000n,
      endFrame: 150000n,
      trackIds: ["missing"],
    });
    expect(
      none.some(
        (op) =>
          op.op === "fillRect" &&
          op.style === "#ffffff" &&
          Math.abs(op.alpha - 0.35) < 1e-9,
      ),
    ).toBe(false);
  });

  it("draws selection edges for every track when trackIds is omitted", () => {
    const { ctx, ops } = createRecordingContext();
    drawClipLayer({
      ctx,
      width: 900,
      height: 288,
      edl: threeTrackEdl(),
      view: { framesPerPixel: 1000, viewStartFrame: 0n },
      trackHeight: 96,
      lanesTop: 0,
      selection: { startFrame: 50000n, endFrame: 150000n },
    });
    const edges = ops.filter(
      (op) =>
        op.op === "fillRect" &&
        op.style === "#ffffff" &&
        op.alpha === 1 &&
        op.w === 1,
    );
    expect(edges.map((op) => [op.x, op.y, op.h])).toEqual([
      [50, 0, 96],
      [149, 0, 96],
      [50, 96, 96],
      [149, 96, 96],
      [50, 192, 96],
      [149, 192, 96],
    ]);
  });

  it("returns null for non-positive track height, out-of-range lanes and zero-width clips", () => {
    const edl: Edl = {
      sampleRate: 48000,
      selectedTrackId: "t1",
      selectedClipIds: ["a"],
      tracks: [makeTrack("t1", 0)],
      clips: [makeClip({ durationFrames: 0n })],
    };
    const view = { framesPerPixel: 100, viewStartFrame: 0n };
    expect(hitTestClipAt(edl, view, 0, 0, 1, 1, ["a"])).toBeNull();
    expect(hitTestClipAt(edl, view, 96, 0, 1, -1, ["a"])).toBeNull();
    expect(hitTestClipAt(edl, view, 96, 0, 1, 96, ["a"])).toBeNull();
    expect(hitTestClipAt(edl, view, 96, 0, 1, 50, ["a"])).toBeNull();
  });

  it("skips out-of-viewport playhead handles and out-of-bounds snap lines", () => {
    const handle = createRecordingContext();
    const phView = { framesPerPixel: 600, viewStartFrame: 0n };
    drawPlayheadHandleLayer(handle.ctx, 100, 28, phView, 86400n);
    expect(handle.ops).toHaveLength(0);

    const playhead = createRecordingContext();
    drawPlayheadLayer(playhead.ctx, 100, 300, phView, 6000n, 120000n);
    expect(
      playhead.ops.filter((op) => op.op === "fillRect").map((op) => op.style),
    ).toEqual(["#ffffff"]);

    const offscreen = createRecordingContext();
    drawPlayheadLayer(offscreen.ctx, 100, 300, phView, 6000n, 120000n);
    expect(offscreen.ops.find((op) => op.style === "#fff200")).toBeUndefined();

    const noLine = createRecordingContext();
    drawPlayheadLayer(
      noLine.ctx,
      100,
      300,
      { framesPerPixel: 600, viewStartFrame: 60000n },
      6000n,
    );
    expect(noLine.ops).toHaveLength(0);
  });
});
