// @vitest-environment jsdom
import { mockedGetTrackMetadata, makeTrack, renderPlayer, emitFirstAudio } from "./playerBarTestUtils";
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlayerBar } from "./PlayerBar";
import { usePlayerStore } from "../../store/playerStore";
import { metadataCache } from "../../utils/metadata/cache";
import { useAuthStore } from "../../store/authStore";

// Some files in a folder carry a COPIED tag title (the same `common.title` on
// several different files). That title is not trustworthy for the file being
// played, so the bar keeps the filename-derived title. The heuristic compares
// against the CURRENT queue and the in-RAM metadata cache only.
describe("PlayerBar TrackInfo falls back to the filename for a copied tag title", () => {
  const COPIED_TITLE = "One Piece - 0055 - ...";
  const REAL_METADATA = {
    title: COPIED_TITLE,
    artist: "Some Artist",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    size: 1000,
    v: 8,
  };

  function seedSiblingEntry(title: string, v = 8) {
    metadataCache.set("flac-237", {
      title,
      artist: "Some Artist",
      duration: 0,
      durationEstimated: false,
      pictureData: null,
      pictureDataFull: null,
      size: 1000,
      v,
    });
  }

  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    mockedGetTrackMetadata.mockResolvedValue({ ...REAL_METADATA });
    useAuthStore.setState({ accessToken: "tok" });
    metadataCache.clear();
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    metadataCache.clear();
    usePlayerStore.setState({
      currentTrack: null,
      originalQueue: [],
      playbackQueue: [],
    });
    vi.restoreAllMocks();
  });

  async function settleOneFetch() {
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("drops the title when another file in the SAME folder already carries it", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      parentId: "F",
      originalName: "ok_241.flac",
    });
    const sibling = makeTrack({
      id: "flac-237",
      title: "ok_237",
      artist: "",
      parentId: "F",
      originalName: "ok_237.flac",
    });
    usePlayerStore.setState({
      currentTrack: track,
      originalQueue: [track, sibling],
    });
    seedSiblingEntry(COPIED_TITLE);

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");
    await settleOneFetch();

    expect(usePlayerStore.getState().currentTrack?.title).toBe("ok_241");
    expect(screen.getByText("ok_241")).toBeTruthy();
    expect(screen.queryByText(COPIED_TITLE)).toBeNull();
  });

  it("applies the title when the same-title file lives in a DIFFERENT folder", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      parentId: "F",
      originalName: "ok_241.flac",
    });
    const otherFolder = makeTrack({
      id: "flac-237",
      title: "ok_237",
      artist: "",
      parentId: "G",
      originalName: "ok_237.flac",
    });
    usePlayerStore.setState({
      currentTrack: track,
      originalQueue: [track, otherFolder],
    });
    seedSiblingEntry(COPIED_TITLE);

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe(COPIED_TITLE);
    });
    expect(await screen.findByText(COPIED_TITLE)).toBeTruthy();
  });

  it("applies the title when the sibling has only a placeholder (v9) entry", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      parentId: "F",
      originalName: "ok_241.flac",
    });
    const sibling = makeTrack({
      id: "flac-237",
      title: "ok_237",
      artist: "",
      parentId: "F",
      originalName: "ok_237.flac",
    });
    usePlayerStore.setState({
      currentTrack: track,
      originalQueue: [track, sibling],
    });
    seedSiblingEntry(COPIED_TITLE, 9);

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe(COPIED_TITLE);
    });
  });

  it("applies the title when the only matching cache row is the file itself", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      parentId: "F",
      originalName: "ok_241.flac",
    });
    usePlayerStore.setState({ currentTrack: track, originalQueue: [track] });
    // The playing file's own row: never a confirming sibling.
    metadataCache.set("flac-241", {
      title: COPIED_TITLE,
      artist: "Some Artist",
      duration: 0,
      durationEstimated: false,
      pictureData: null,
      pictureDataFull: null,
      size: 1000,
      v: 8,
    });

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe(COPIED_TITLE);
    });
  });

  it("applies the title when the folder id is missing", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      originalName: "ok_241.flac",
    });
    const sibling = makeTrack({
      id: "flac-237",
      title: "ok_237",
      artist: "",
      originalName: "ok_237.flac",
    });
    usePlayerStore.setState({
      currentTrack: track,
      originalQueue: [track, sibling],
    });
    seedSiblingEntry(COPIED_TITLE);

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe(COPIED_TITLE);
    });
  });
});


// B9: TrackInfo used to read the token with useAuthStore.getState() — a
// snapshot taken at render. A rotated token never re-ran the fetch effect, so
// a 401-pinned placeholder survived the refresh. The token must be a reactive
// selector dep: a new token re-arms the fetch (with the NEW bearer).
describe("PlayerBar TrackInfo re-fetches when the access token rotates (B9)", () => {
  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    mockedGetTrackMetadata.mockResolvedValue({
      title: "Song",
      artist: "Artist",
      duration: 0,
      durationEstimated: false,
      pictureData: null,
      pictureDataFull: null,
      size: 1000,
      v: 8,
    });
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    usePlayerStore.setState({ currentTrack: null });
    vi.restoreAllMocks();
  });

  it("token rotation re-runs the fetch with the NEW token (no stale snapshot)", async () => {
    renderPlayer();
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(mockedGetTrackMetadata.mock.calls[0]?.[1]).toBe("tok");

    act(() => {
      useAuthStore.setState({ accessToken: "tok-2" });
    });
    // The re-armed effect defers again (TASK-3), so the engine's proof for the
    // same track re-opens the gate. Without the reactive token the effect
    // would never re-run and this event would trigger nothing.
    emitFirstAudio("track-1");

    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(2);
    });
    expect(mockedGetTrackMetadata.mock.calls[1]?.[1]).toBe("tok-2");
  });
});


describe("PlayerBar deferred metadata (TASK-3: out of the first-byte window)", () => {
  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    mockedGetTrackMetadata.mockResolvedValue({
      title: "Song",
      artist: "Artist",
      duration: 0,
      size: 1000,
      pictureData: null,
      pictureDataFull: null,
      v: 8,
    } as never);
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    usePlayerStore.setState({ currentTrack: null });
    vi.restoreAllMocks();
  });

  it("commit -> NO metadata request at all (the 1.5MB head read must not race mpv's first byte)", async () => {
    renderPlayer();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await Promise.resolve();
    });
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
  });

  it("first-audio -> the request fires once, for THIS track", async () => {
    renderPlayer();
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(mockedGetTrackMetadata).toHaveBeenCalledWith(
      "track-1",
      "tok",
      undefined,
      undefined,
      expect.any(Object),
      false,
      "playback",
    );
  });

  it("another track's first-audio does not open this track's gate", async () => {
    renderPlayer();
    emitFirstAudio("some-other-track");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
  });

  it("track switch before first-audio: the OLD track never fetches, the new one does on its own proof", async () => {
    const { rerender } = renderPlayer();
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
    emitFirstAudio("track-2");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(mockedGetTrackMetadata.mock.calls.map((call) => call[0])).toEqual([
      "track-2",
    ]);
  });

  it("a late first-audio of the REPLACED track does not fetch it either", async () => {
    const { rerender } = renderPlayer();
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
    emitFirstAudio("track-1");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
  });
});
