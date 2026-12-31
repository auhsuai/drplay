// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MouseEvent } from "react";
import type { Track } from "../types";
import { useMenuDownload } from "./useMenuDownload";
import { mockedInvoke, t, makeTrack } from "./useMenuDownload.testUtils";

const { MockChannel } = vi.hoisted(() => {
  class MockChannel {
    onmessage: (event: unknown) => void;
    constructor(onmessage: (event: unknown) => void) {
      this.onmessage = onmessage;
    }
  }
  return { MockChannel };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: MockChannel }));
vi.mock("@tauri-apps/api/path", () => ({ join: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../utils/apiClient", () => ({ getValidToken: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock("../utils/downloadPath", () => ({
  getEffectiveDownloadPath: vi.fn(),
  getCustomDownloadPath: vi.fn(),
}));

function source3Track(): Track {
  const showId = "vs3_1234567890abcdef12345678";
  const episodeId = "ve3_abcdef1234567890abcdef12";
  return makeTrack({
    id: `source3:${showId}:${episodeId}`,
    source: "source3",
    title: "Tập 11",
    artist: "KK - Vietsub",
    originalName: "Tập 11.mp4",
    streamUrl: "",
    source3: {
      showId,
      episodeId,
      epKey: "11",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("useMenuDownload Video source 3 guard", () => {
  it("refuses download clicks and never invokes source1/source2 download commands", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        source3Track(),
        () => {},
      );
    });
    expect(result.current.showDownloadDialog).toBe(false);
    expect(result.current.downloadMessage).not.toBeNull();
    expect(mockedInvoke).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.executeDownload();
    });
    expect(
      mockedInvoke.mock.calls.filter(
        ([command]) =>
          command === "video_source_1_download_media" ||
          command === "video_source_2_download_media" ||
          command === "start_file_download",
      ),
    ).toEqual([]);
  });
});
