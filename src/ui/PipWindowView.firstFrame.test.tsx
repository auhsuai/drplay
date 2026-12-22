// @vitest-environment jsdom
import { act, screen, waitFor } from "@testing-library/react";
import type { StateOverride } from "./pipWindowViewTestUtils";
import {
  __hoisted,
  lastVideoSurfaceProps,
  mountView,
  publish,
} from "./pipWindowViewTestUtils";
import { describe, expect, it } from "vitest";
import { PIP_EVENTS } from "../lib/pipWindow";
import { VIDEO_FIRST_FRAME_EVENT } from "../player/useVideoFirstFrame";

const { mocks } = __hoisted();

const PULL_COMMAND = "video_host_first_frame_presented";

const VIDEO_LOAD: StateOverride = {
  isVideo: true,
  hasTrack: true,
  trackId: "video-1",
  loadAttempt: 1,
};

function setPullAnswer(answer: boolean): void {
  mocks.invoke.mockImplementation((command: string) =>
    Promise.resolve(command === PULL_COMMAND ? answer : undefined),
  );
}

async function waitForFirstFrameListener(): Promise<void> {
  await waitFor(() => {
    expect(mocks.listenHandlers.has(VIDEO_FIRST_FRAME_EVENT)).toBe(true);
  });
}

async function deliverFirstFrame(): Promise<void> {
  const handler = mocks.listenHandlers.get(VIDEO_FIRST_FRAME_EVENT);
  if (handler === undefined)
    throw new Error("expected video-first-frame listener");
  await act(async () => {
    handler({ payload: undefined });
    await Promise.resolve();
  });
}

async function publishEvent(event: string, payload: unknown): Promise<void> {
  const handler = mocks.listenHandlers.get(event);
  if (handler === undefined) throw new Error(`expected ${event} listener`);
  await act(async () => {
    handler({ payload });
    await Promise.resolve();
  });
}

describe("PipWindowView first-frame gating", () => {
  it("starts false before the first frame and turns true after the push event", async () => {
    setPullAnswer(false);
    await mountView();
    await publish(VIDEO_LOAD);
    await waitForFirstFrameListener();

    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(false);

    await deliverFirstFrame();
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(true);
  });

  it("pulls true on mount when a frame was already presented before PiP opened", async () => {
    setPullAnswer(true);
    await mountView();
    await publish(VIDEO_LOAD);

    await waitFor(() => {
      expect(lastVideoSurfaceProps().hasFirstFrame).toBe(true);
    });
  });

  it("stays false while paused before the first frame", async () => {
    setPullAnswer(false);
    await mountView();
    await publish({ ...VIDEO_LOAD, isPlaying: false });
    await waitForFirstFrameListener();

    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(false);
  });

  it("resets to false on a media change and turns true only for the new frame", async () => {
    setPullAnswer(false);
    await mountView();
    await publish(VIDEO_LOAD);
    await waitForFirstFrameListener();
    await deliverFirstFrame();
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(true);

    await publish({ ...VIDEO_LOAD, trackId: "video-2", loadAttempt: 2 });
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(false);

    await waitForFirstFrameListener();
    await deliverFirstFrame();
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(true);
  });

  it("resets to false when the same track is loaded again (new attempt)", async () => {
    setPullAnswer(false);
    await mountView();
    await publish(VIDEO_LOAD);
    await waitForFirstFrameListener();
    await deliverFirstFrame();
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(true);

    await publish({ ...VIDEO_LOAD, loadAttempt: 2 });
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(false);

    await waitForFirstFrameListener();
    await deliverFirstFrame();
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(true);
  });

  it("keeps the first-frame state across a surface refresh for the same load", async () => {
    setPullAnswer(false);
    await mountView();
    await publish(VIDEO_LOAD);
    await waitForFirstFrameListener();
    await deliverFirstFrame();
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(true);

    await publishEvent(PIP_EVENTS.refreshSurface, undefined);
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(true);
  });

  it("keeps the cover while not owning the host and drops it once the frame exists", async () => {
    setPullAnswer(false);
    await mountView();
    await publish(VIDEO_LOAD);

    expect(screen.queryByTestId("pip-cover")).not.toBeNull();

    await publishEvent(PIP_EVENTS.owner, { owner: "pip" });
    await waitForFirstFrameListener();
    expect(screen.queryByTestId("pip-cover")).toBeNull();
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(false);

    await deliverFirstFrame();
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(true);
    expect(lastVideoSurfaceProps().active).toBe(true);
  });

  it("does not subscribe while the media has no load identity", async () => {
    await mountView();
    await publish({
      isVideo: true,
      hasTrack: true,
      trackId: "video-1",
      loadAttempt: null,
    });

    expect(mocks.invoke).not.toHaveBeenCalledWith(PULL_COMMAND);
    expect(lastVideoSurfaceProps().hasFirstFrame).toBe(false);
  });
});
