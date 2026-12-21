import { act, renderHook } from "@testing-library/react";
import { vi } from "vitest";
import type { MouseEvent } from "react";
import type { TFunction } from "i18next";
import type { Track } from "../types";
import { invoke } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { fetchWithAuth, getValidToken } from "../utils/apiClient";
import { getCustomDownloadPath, getEffectiveDownloadPath } from "../utils/downloadPath";
import { useMenuDownload } from "./useMenuDownload";
import en from "../locales/en/translation.json";

export const mockedInvoke = vi.mocked(invoke);

export const mockedGetValidToken = vi.mocked(getValidToken);

export const mockedFetchWithAuth = vi.mocked(fetchWithAuth);

export const mockedGetEffectiveDownloadPath = vi.mocked(getEffectiveDownloadPath);

export const mockedGetCustomDownloadPath = vi.mocked(getCustomDownloadPath);

export const mockedJoin = vi.mocked(join);

export const mockedOpen = vi.mocked(open);

export const t = ((key: string, fallback?: string) => {
  let acc: unknown = en;
  for (const part of key.split(".")) {
    if (typeof acc === "object" && acc !== null) {
      acc = (acc as Record<string, unknown>)[part];
    } else {
      return fallback ?? "";
    }
  }
  return (typeof acc === "string" ? acc : fallback) ?? "";
}) as unknown as TFunction;

export function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "file-123",
    title: "Test Song",
    artist: "Test Artist",
    streamUrl: "https://example.com/test-song",
    originalName: "test-song.mp3",
    ...overrides,
  };
}

export function metadataResponse(size = "12345", md5Checksum = "abc123") {
  return {
    ok: true,
    json: () => Promise.resolve({ size, md5Checksum }),
  } as unknown as Response;
}

export async function runDownload(track: Track = makeTrack()) {
  const { result } = renderHook(() => useMenuDownload(t));
  act(() => {
    result.current.handleDownloadClick(
      { stopPropagation: () => {} } as unknown as MouseEvent,
      track,
      () => {},
    );
  });
  await act(async () => {
    await result.current.executeDownload();
  });
  return result;
}

export async function flushChain() {
  await act(async () => {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  });
}
