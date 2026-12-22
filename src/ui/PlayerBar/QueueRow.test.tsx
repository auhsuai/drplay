// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import { QueueRow } from "./QueueRow";
import { getTrackMetadata } from "../../utils/metadata";
import { useAuthStore } from "../../store/authStore";

// The fetch pipeline is the shared useTrackMetadata lifecycle; the metadata
// layer (music-metadata + IndexedDB) and the row menu are out of scope here.
// V_PLACEHOLDER mirrors src/utils/metadata/constants.ts (9).
vi.mock("../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
  V_PLACEHOLDER: 9,
}));
vi.mock("../components/MoreMenu", () => ({ MoreMenu: () => null }));

const mockedFetch = vi.mocked(getTrackMetadata);

const TRACK: Track = {
  id: "track-1",
  title: "Song",
  artist: "Artist",
  streamUrl: "",
  size: 1000,
  originalName: "song.mp3",
};

function metadata(over: Record<string, unknown> = {}): never {
  return {
    title: "Song",
    artist: "Unknown Artist",
    duration: 0,
    durationEstimated: true,
    pictureData: null,
    pictureDataFull: null,
    size: 123,
    v: 9,
    outcome: "transient_failure",
    provisional: true,
    ...over,
  } as never;
}

function renderRow() {
  return render(
    <QueueRow
      track={TRACK}
      isCurrent={false}
      isChecked={false}
      selectionMode={false}
      onActivate={vi.fn()}
      onToggleSelected={vi.fn()}
      onRemoveFromQueue={vi.fn()}
    />,
  );
}

describe("QueueRow metadata loaded parity with SongCard (D23)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    cleanup();
    useAuthStore.setState({ accessToken: null });
  });

  it("a v:9 placeholder is NOT a load: no duration, no size in the subtitle", async () => {
    mockedFetch.mockResolvedValue(metadata());
    renderRow();

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText("Song")).not.toBeNull();
    expect(screen.queryByText("–")).toBeNull();
    expect(screen.queryByText("123 B")).toBeNull();
  });

  it("real metadata (v:8) still renders duration • size", async () => {
    mockedFetch.mockResolvedValue(
      metadata({
        duration: 123,
        durationEstimated: false,
        size: 5 * 1024 * 1024,
        v: 8,
        outcome: "success",
        provisional: false,
      }),
    );
    renderRow();

    expect(await screen.findByText("2:03")).not.toBeNull();
    expect(screen.getByText("5 MB")).not.toBeNull();
  });

  it("a rotated access token re-runs the fetch with the NEW token (B9)", async () => {
    mockedFetch.mockResolvedValue(metadata());
    renderRow();

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(mockedFetch.mock.calls[0]?.[1]).toBe("tok");

    act(() => {
      useAuthStore.setState({ accessToken: "tok-2" });
    });

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    expect(mockedFetch.mock.calls[1]?.[1]).toBe("tok-2");
  });
});

describe("QueueRow click activation regression", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue(metadata());
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    cleanup();
    useAuthStore.setState({ accessToken: null });
  });

  it("plain click on a non-current row activates it for play with click modifiers", () => {
    const onActivate = vi.fn();
    render(
      <QueueRow
        track={TRACK}
        isCurrent={false}
        isChecked={false}
        selectionMode={false}
        onActivate={onActivate}
        onToggleSelected={vi.fn()}
        onRemoveFromQueue={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Song"));
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith({
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    });
  });

  it("clicking the current row does not activate", () => {
    const onActivate = vi.fn();
    render(
      <QueueRow
        track={TRACK}
        isCurrent
        isChecked={false}
        selectionMode={false}
        onActivate={onActivate}
        onToggleSelected={vi.fn()}
        onRemoveFromQueue={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Song"));
    expect(onActivate).not.toHaveBeenCalled();
  });
});

describe("QueueRow Telegram metadata guard", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    cleanup();
    useAuthStore.setState({ accessToken: null });
  });

  it("never calls Drive metadata for a Telegram track even with a Google token", async () => {
    render(
      <QueueRow
        track={{
          ...TRACK,
          id: "-1001:7",
          title: "TG Song",
          source: "telegram",
          durationSecs: 180,
        }}
        isCurrent={false}
        isChecked={false}
        selectionMode={false}
        onActivate={vi.fn()}
        onToggleSelected={vi.fn()}
        onRemoveFromQueue={vi.fn()}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});
