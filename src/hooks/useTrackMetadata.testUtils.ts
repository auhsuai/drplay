import { act, renderHook } from "@testing-library/react";
import { vi } from "vitest";
import { useTrackMetadata } from "./useTrackMetadata";
import type { TrackMetadataOptions } from "./useTrackMetadata";
import { getTrackMetadata } from "../utils/metadata";
import { buildCoverBlobUrl, revokeCoverBlobUrl } from "../utils/coverStore";
import type { CachedMetadata } from "../utils/metadata";

export const mockedFetch = vi.mocked(getTrackMetadata);

export const mockedBuildCover = vi.mocked(buildCoverBlobUrl);

export const mockedRevokeBlob = vi.mocked(revokeCoverBlobUrl);

export function makeMetadata(overrides: Partial<CachedMetadata> = {}): CachedMetadata {
  return {
    title: "Real Title",
    artist: "Real Artist",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    // exactOptionalPropertyTypes forbids an explicit undefined for the
    // optional pictureFormat — only add it when an override provides it.
    ...(overrides.pictureFormat !== undefined
      ? { pictureFormat: overrides.pictureFormat }
      : {}),
    ...overrides,
  };
}

export async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

export function renderTrackMetadata(options: Partial<TrackMetadataOptions> = {}) {
  // Stable callback identities across re-renders: inline vi.fn()s would change
  // identity on every render and retrigger the effect (they are in the deps).
  const onMetadata = vi.fn();
  const onError = vi.fn();
  const renderResult = renderHook(() =>
    useTrackMetadata({
      fileId: "file-1",
      token: "tok",
      size: 1024,
      originalName: "song.mp3",
      onMetadata,
      onError,
      ...options,
    }),
  );
  return { ...renderResult, onMetadata, onError };
}
