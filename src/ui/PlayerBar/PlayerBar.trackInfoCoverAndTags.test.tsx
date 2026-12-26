// @vitest-environment jsdom
import {
  mockedGetTrackMetadata,
  makeTrack,
  renderPlayer,
  emitFirstAudio,
  StoreWiredPlayerBar,
} from "./playerBarTestUtils";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { PlayerBar } from "./PlayerBar";
import { usePlayerStore } from "../../store/playerStore";
import { useAuthStore } from "../../store/authStore";
import * as errorLog from "../../utils/errorLog";

describe("PlayerBar track cover in TrackInfo (full picture, no drplay://)", () => {
  let createObjectURLSpy: MockInstance<(obj: Blob | MediaSource) => string>;

  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    useAuthStore.setState({ accessToken: "tok" });
    // jsdom does NOT implement URL.createObjectURL / revokeObjectURL (both
    // are undefined at runtime) — install observable spies so the blob URL
    // contract can be asserted.
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        writable: true,
        value: vi.fn(),
      });
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        writable: true,
        value: vi.fn(),
      });
    }
    createObjectURLSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-playerbar-cover");
    mockedGetTrackMetadata.mockResolvedValue({
      title: "Song",
      artist: "Artist",
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureDataFull: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      pictureFormat: "image/jpeg",
    } as never);
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    vi.restoreAllMocks();
  });

  it("renders the cover from the THUMB picture bytes in the 48px track box (blob src, object-cover)", async () => {
    const { container } = renderPlayer();
    // TASK-3: no metadata request until the engine proves audio flows.
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
    emitFirstAudio("track-1");
    const img = await screen.findByAltText("Song");

    expect(img.getAttribute("src")).toBe("blob:mock-playerbar-cover");
    expect(img.className).toContain("object-cover");
    // The 48px track box is a thumb surface: draw the 4-byte thumb, not the
    // full bytes, and never trigger a full-cover refetch.
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.size).toBe(4);
    expect(blobArg.type).toBe("image/jpeg");
    expect(mockedGetTrackMetadata).toHaveBeenCalledWith(
      "track-1",
      "tok",
      undefined,
      undefined,
      expect.any(Object),
      false,
      // B5: the player bar is the playback path.
      "playback",
    );
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    expect(container.querySelector("img")).not.toBeNull();
  });

  it("keeps the Music icon (no img) when metadata has no picture bytes", async () => {
    mockedGetTrackMetadata.mockResolvedValue({
      title: "Song",
      artist: "Artist",
      duration: 0,
      size: 0,
      pictureData: null,
      pictureDataFull: null,
      pictureFormat: undefined,
    } as never);
    const { container } = renderPlayer();
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(container.querySelector("img")).toBeNull();
    expect(createObjectURLSpy).not.toHaveBeenCalled();
  });

  it("drops to the icon when the cover blob image errors (corrupt bytes)", async () => {
    const { container } = renderPlayer();
    emitFirstAudio("track-1");
    const img = await screen.findByAltText("Song");
    expect(img.getAttribute("src")).toBe("blob:mock-playerbar-cover");

    expect(() => fireEvent.error(img)).not.toThrow();

    expect(container.querySelector("img")).toBeNull();
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
  });

  it("re-fetches metadata when the current track changes (cover follows the new track)", async () => {
    const { rerender } = renderPlayer();
    emitFirstAudio("track-1");
    await screen.findByAltText("Song");
    mockedGetTrackMetadata.mockClear();

    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2", title: "Song 2" })}
        isPlaying={false}
        onTogglePlay={vi.fn()}
        onNextTrack={vi.fn()}
        onPrevTrack={vi.fn()}
        playMode="normal"
        onTogglePlayMode={vi.fn()}
        onExpandNowPlaying={vi.fn()}
        onSelectTrack={vi.fn()}
        isQueueOpen={false}
        onToggleQueue={vi.fn()}
      />,
    );

    // TASK-3: the NEW track's own proof, not the previous track's event.
    emitFirstAudio("track-2");
    await screen.findByAltText("Song 2");
    expect(mockedGetTrackMetadata).toHaveBeenCalledWith(
      "track-2",
      "tok",
      undefined,
      undefined,
      expect.any(Object),
      false,
      "playback",
    );
    expect(screen.queryByAltText("Song")).toBeNull();
  });
});

describe("PlayerBar TrackInfo folds fetched tags into the store (tags fix)", () => {
  const REAL_METADATA = {
    title: "Real Title",
    artist: "Real Artist",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    size: 1000,
    v: 8,
  };
  const PLACEHOLDER_METADATA = {
    title: "Song",
    artist: "Unknown Artist",
    duration: 0,
    durationEstimated: true,
    pictureData: null,
    pictureDataFull: null,
    size: 1000,
    v: 9,
  };

  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    usePlayerStore.setState({ currentTrack: null });
    vi.restoreAllMocks();
  });

  it("BUG regression: real metadata (v:8) replaces the filename title and empty artist in the store", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    mockedGetTrackMetadata.mockResolvedValue({ ...REAL_METADATA });
    renderPlayer({ currentTrack: makeTrack({ title: "Song", artist: "" }) });
    emitFirstAudio("track-1");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe("Real Title");
    });
    expect(usePlayerStore.getState().currentTrack?.artist).toBe("Real Artist");
  });

  it("BUG regression: the PlayerBar title/artist TEXT updates to the fetched metadata (store wired like App)", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    mockedGetTrackMetadata.mockResolvedValue({ ...REAL_METADATA });
    render(<StoreWiredPlayerBar />);
    emitFirstAudio("track-1");

    expect(await screen.findByText("Real Title")).toBeTruthy();
    expect(screen.getByText("Real Artist")).toBeTruthy();
  });

  it("BUG regression: a v:9 placeholder entry leaves the store untouched (same reference)", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    const initialTrack = usePlayerStore.getState().currentTrack;
    mockedGetTrackMetadata.mockResolvedValue({ ...PLACEHOLDER_METADATA });
    renderPlayer({ currentTrack: makeTrack({ title: "Song", artist: "" }) });
    emitFirstAudio("track-1");

    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(usePlayerStore.getState().currentTrack).toBe(initialTrack);
  });

  it("BUG regression: real entry with artist 'Unknown Artist' applies the title but keeps the empty artist", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    mockedGetTrackMetadata.mockResolvedValue({
      ...REAL_METADATA,
      artist: "Unknown Artist",
    });
    renderPlayer({ currentTrack: makeTrack({ title: "Song", artist: "" }) });
    emitFirstAudio("track-1");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe("Real Title");
    });
    expect(usePlayerStore.getState().currentTrack?.artist).toBe("");
  });

  it("BUG regression: abort on unmount skips setState and logs no error (stale-guard via AbortController)", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    const captureErrorSpy = vi.spyOn(errorLog, "captureError");
    let resolveFetch!: (value: never) => void;
    mockedGetTrackMetadata.mockReturnValue(
      new Promise<never>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    const { unmount } = renderPlayer({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    unmount();
    resolveFetch({ ...REAL_METADATA } as never);
    await act(async () => {
      await Promise.resolve();
    });
    expect(captureErrorSpy).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().currentTrack?.title).toBe("Song");
  });
});

// The play intent commits the new track to the store SYNCHRONOUSLY
// (usePlayerTrackPlayback), while the previous track's metadata read can still
// resolve before React flushes the TrackInfo re-render (and therefore before
// useEffect cleanup aborts that read). The resolved tags then belong to a file
// that is no longer current and must never be painted onto the new track.
describe("PlayerBar TrackInfo ignores metadata that lands after the track changed (stale race)", () => {
  const REAL_A = {
    title: "Title A",
    artist: "Artist A",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    size: 1000,
    v: 8,
  };

  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    useAuthStore.setState({ accessToken: "tok" });
    usePlayerStore.setState({ currentTrack: null });
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    usePlayerStore.setState({ currentTrack: null });
    vi.restoreAllMocks();
  });

  it("D (diagnostic): a hanging read for the old track never pins its title on the new track", async () => {
    // Every read hangs: A's metadata is still in flight at the switch, and B's
    // own read never settles either (so the bar can only use B's prop values).
    mockedGetTrackMetadata.mockImplementation(() => new Promise(() => {}));
    const trackA = makeTrack({
      id: "flac-000",
      title: "One Piece - 0055 - ...",
      artist: "Artist A",
      originalName: "One Piece - 0055 - ....flac",
    });
    const trackB = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      originalName: "ok_241.flac",
    });

    const { rerender } = renderPlayer({ currentTrack: trackA });
    // A's read is open (and never settles) when the app switches tracks.
    emitFirstAudio("flac-000");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });

    rerender(
      <PlayerBar
        currentTrack={trackB}
        isPlaying={false}
        onTogglePlay={vi.fn()}
        onNextTrack={vi.fn()}
        onPrevTrack={vi.fn()}
        playMode="normal"
        onTogglePlayMode={vi.fn()}
        onExpandNowPlaying={vi.fn()}
        onSelectTrack={vi.fn()}
        isQueueOpen={false}
        onToggleQueue={vi.fn()}
      />,
    );

    expect(screen.queryByText("One Piece - 0055 - ...")).toBeNull();
    expect(screen.getByText("ok_241")).toBeTruthy();
    expect(screen.getByText("Unknown artist")).toBeTruthy();
  });

  it("R: metadata resolved for the previous track after the switch never writes the store", async () => {
    const trackA = makeTrack({
      id: "track-1",
      title: "Filename A",
      artist: "Artist A prop",
    });
    const trackB = makeTrack({
      id: "track-2",
      title: "Title B",
      artist: "Artist B",
    });
    usePlayerStore.setState({ currentTrack: trackA });

    let resolveA!: (value: never) => void;
    mockedGetTrackMetadata.mockReturnValueOnce(
      new Promise<never>((resolve) => {
        resolveA = resolve;
      }),
    );

    renderPlayer({ currentTrack: trackA });
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });

    // The play intent commits B to the store SYNCHRONOUSLY, and the superseded
    // read for A settles before React flushes the re-render whose effect
    // cleanup would abort it. One act block keeps that interleaving.
    await act(async () => {
      usePlayerStore.getState().setCurrentTrack(trackB);
      resolveA({ ...REAL_A } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(usePlayerStore.getState().currentTrack?.title).toBe("Title B");
    expect(usePlayerStore.getState().currentTrack?.artist).toBe("Artist B");
    expect(screen.queryByText("Title A")).toBeNull();
    expect(screen.queryByText("Artist A")).toBeNull();
  });
});
