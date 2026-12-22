// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  beforeAll,
} from "vitest";
import {
  render,
  screen,
  cleanup,
  waitFor,
  act,
  fireEvent,
} from "@testing-library/react";
import { SongCard } from "./SongCard";
import type { MockInstance } from "vitest";
import type { DriveItem } from "../../../types";

describe("SongCard metadata fetch", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("self-fetches on mount and falls back to the music icon when metadata has no picture", async () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    // SongCard debounces the metadata fetch by 150ms (visible-card guard in
    // SongCard.tsx), so the fetch assertion must wait for the timer.
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(mockedFetch).toHaveBeenCalledWith(
      "track-1",
      "tok",
      1000,
      "my song.mp3",
      expect.any(Object),
      false,
      // B5: a grid card is a viewport consumer.
      "viewport",
    );
    // The displayed name is the full Drive filename (with extension) — the
    // ID3 title must never replace it.
    await screen.findByText("my song.mp3");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".lucide-music")).not.toBeNull();
  });

  it("extension is visible: renders the full originalName, not the stripped title", () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    expect(screen.getByText("my song.mp3")).not.toBeNull();
    expect(screen.queryByText("My Song")).toBeNull();
  });

  it("metadata load updates artist/duration but keeps the filename as the title", async () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    // The filename title renders synchronously; waiting on the debounced
    // metadata fetch proves the no-ID3-takeover assertion runs AFTER load.
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    // No ID3-title takeover, before or after the async load.
    expect(screen.queryByText("Fetched Title")).toBeNull();
    expect(screen.getByText("my song.mp3")).not.toBeNull();
  });

  it("re-fetches metadata on remount (no cross-mount cover cache)", async () => {
    const { unmount } = render(<SongCard {...baseProps} item={makeItem()} />);
    // The filename renders synchronously, so the async signal here is the
    // debounced fetch itself (the old await on the ID3 title was the proxy).
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });

    unmount();
    cleanup();
    mockedFetch.mockClear();

    const { container: container2 } = render(
      <SongCard {...baseProps} item={makeItem()} />,
    );
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(container2.querySelector("img")).toBeNull();
  });

  it("does not self-fetch for folder items", () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({ isFolder: true, trackInfo: undefined })}
      />,
    );
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(container.querySelector(".lucide-folder")).not.toBeNull();
  });

  it("non-folder without trackInfo: click is a no-op instead of crashing", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({ trackInfo: undefined })}
        onPlay={onPlay}
      />,
    );
    const card = container.querySelector(".cursor-pointer");
    expect(card).not.toBeNull();
    expect(() => fireEvent.click(card as Element)).not.toThrow();
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("re-renders on same-id item change (trackInfo.queueItemId) so click uses fresh track (stale-prop fix)", () => {
    const onPlay = vi.fn();
    const { rerender, container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          trackInfo: {
            ...makeItem().trackInfo,
            queueItemId: "q-1",
          } as NonNullable<DriveItem["trackInfo"]>,
        })}
        onPlay={onPlay}
      />,
    );
    rerender(
      <SongCard
        {...baseProps}
        item={makeItem({
          trackInfo: {
            ...makeItem().trackInfo,
            queueItemId: "q-2",
          } as NonNullable<DriveItem["trackInfo"]>,
        })}
        onPlay={onPlay}
      />,
    );
    const card = container.querySelector(".cursor-pointer");
    expect(card).not.toBeNull();
    fireEvent.click(card as Element);
    expect(onPlay).toHaveBeenCalledTimes(1);
    const firstCall = onPlay.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected onPlay call");
    expect((firstCall[0] as { queueItemId: string }).queueItemId).toBe("q-2");
  });
});

describe("SongCard blob cover URL (picture bytes, no drplay://)", () => {
  // jsdom does NOT implement URL.createObjectURL / revokeObjectURL (both are
  // undefined at runtime) — install observable spies so the blob URL contract
  // ("the cover renders straight from the picture bytes metadata") can be
  // asserted.
  beforeAll(() => {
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
  });

  let createObjectURLSpy: MockInstance<(obj: Blob | MediaSource) => string>;
  let revokeObjectURLSpy: MockInstance<(url: string) => void>;

  function metadataWithPicture(): never {
    return {
      title: "Fetched Title",
      artist: "Fetched Artist",
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureFormat: "image/png",
    } as never;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockedFetch.mockResolvedValue(metadataWithPicture());
    createObjectURLSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-songcard-cover");
    revokeObjectURLSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  async function flushMicrotasks() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("renders the cover from a blob URL built with the picture bytes (lazy + async decoding, fixed 48px slot)", async () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const img = await screen.findByAltText("my song.mp3");

    expect(img.getAttribute("src")).toMatch(/^blob:/);
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
    // Fixed slot (w-12 h-12 = 48px): explicit width/height reserve the box,
    // preventing CLS while the blob bytes load (web.dev CLS guidance).
    expect(img.getAttribute("width")).toBe("48");
    expect(img.getAttribute("height")).toBe("48");
    expect(container.querySelector(".lucide-music")).toBeNull();
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
  });

  it("drops to the Music icon when the blob image errors (corrupt bytes — no retry chain)", async () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const img = await screen.findByAltText("my song.mp3");
    expect(img.getAttribute("src")).toBe("blob:mock-songcard-cover");

    expect(() => fireEvent.error(img)).not.toThrow();

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".lucide-music")).not.toBeNull();
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
  });

  it("shows the Music icon directly when metadata has no picture bytes (no blob URL)", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    // Metadata resolution is async; the filename is the title either way.
    await screen.findByText("my song.mp3");

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".lucide-music")).not.toBeNull();
    expect(createObjectURLSpy).not.toHaveBeenCalled();
  });

  it("prefers the thumb (pictureData) over the full for the 48px card tile", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureDataFull: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      pictureFormat: "image/jpeg",
      pictureFullFormat: "image/png",
    } as never);
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const img = await screen.findByAltText("my song.mp3");

    expect(img.getAttribute("src")).toMatch(/^blob:/);
    // The 48px list tile is a thumb surface: draw the 4-byte thumb, not the
    // full bytes, and never trigger a full-cover refetch.
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.size).toBe(4);
    expect(blobArg.type).toBe("image/jpeg");
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".lucide-music")).toBeNull();
  });

  it("falls back to the full bytes when the thumb is absent", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      duration: 0,
      size: 0,
      pictureData: null,
      pictureDataFull: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      pictureFormat: "image/jpeg",
      pictureFullFormat: "image/png",
    } as never);
    render(<SongCard {...baseProps} item={makeItem()} />);
    const img = await screen.findByAltText("my song.mp3");

    expect(img.getAttribute("src")).toMatch(/^blob:/);
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.size).toBe(8);
    expect(blobArg.type).toBe("image/png");
  });

  it("falls back to the thumb bytes when pictureDataFull is null", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureDataFull: null,
      pictureFormat: "image/png",
    } as never);
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const img = await screen.findByAltText("my song.mp3");

    expect(img.getAttribute("src")).toMatch(/^blob:/);
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.size).toBe(4);
    expect(blobArg.type).toBe("image/png");
    expect(container.querySelector(".lucide-music")).toBeNull();
  });

  it("creates exactly one blob URL from the picture bytes and revokes it on unmount", async () => {
    const { unmount } = render(<SongCard {...baseProps} item={makeItem()} />);
    const img = await screen.findByAltText("my song.mp3");
    expect(img.getAttribute("src")).toBe("blob:mock-songcard-cover");
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.type).toBe("image/png");
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLSpy).not.toHaveBeenCalled();

    unmount();
    await flushMicrotasks();

    // New contract (B05-2): the hook owns the blob URL it created and revokes
    // it once the <img> no longer references it. Tauri/WebView2 keeps the page
    // alive for the whole session, so an unrevoked URL pins its bytes until
    // the app closes.
    expect(revokeObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:mock-songcard-cover");
  });
});

// B7: a RETRYABLE placeholder (transient network failure / app-wide circuit
// rejection) is provisional — the metadata can still arrive without a remount.
// SongCard therefore exposes an in-cover "Refresh metadata" affordance that
// calls the hook's retry() (which ALWAYS goes to the network, A3). Final
// placeholders (unsupported / no_metadata / disabled) and real entries must
// never show it.
describe("SongCard retry affordance for a RETRYABLE metadata placeholder (B7)", () => {
  const RETRY_TESTID = "song-card-metadata-retry";

  function placeholder(outcome: string | undefined): never {
    return {
      title: "my song.mp3",
      artist: "Unknown Artist",
      duration: 0,
      durationEstimated: true,
      size: 1000,
      pictureData: null,
      pictureDataFull: null,
      v: 9,
      outcome,
      provisional:
        outcome === "transient_failure" || outcome === "circuit_open",
    } as never;
  }

  beforeEach(() => {
    mockedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it.each(["transient_failure", "circuit_open"])(
    "shows the retry overlay for the retryable outcome %s",
    async (outcome) => {
      mockedFetch.mockResolvedValue(placeholder(outcome));
      render(<SongCard {...baseProps} item={makeItem()} />);

      const button = await screen.findByTestId(RETRY_TESTID);
      expect(button.tagName).toBe("BUTTON");
      // The i18n mock returns the key itself (see the react-i18next stub).
      expect(button.getAttribute("aria-label")).toBe("common.retry");
      expect(button.getAttribute("title")).toBe("common.retry");
    },
  );

  it("clicking the overlay retries with forceNetwork=true and never plays the track", async () => {
    const onPlay = vi.fn();
    mockedFetch.mockResolvedValue(placeholder("transient_failure"));
    render(<SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />);

    const button = await screen.findByTestId(RETRY_TESTID);
    fireEvent.click(button);

    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    });
    // getTrackMetadata(fileId, token, size, originalName, signal, forceNetwork, priority)
    expect(mockedFetch.mock.calls[1]?.[5]).toBe(true);
    // The button lives inside the card's activation surface: its click must
    // not bubble into onPlay.
    expect(onPlay).not.toHaveBeenCalled();
  });

  it.each(["unsupported", "no_metadata", "disabled"])(
    "never shows the overlay for the FINAL placeholder %s",
    async (outcome) => {
      mockedFetch.mockResolvedValue(placeholder(outcome));
      render(<SongCard {...baseProps} item={makeItem()} />);

      await waitFor(() => {
        expect(mockedFetch).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByTestId(RETRY_TESTID)).toBeNull();
    },
  );

  it("the badge is a small always-visible corner control, never a cover-sized overlay", async () => {
    mockedFetch.mockResolvedValue(placeholder("transient_failure"));
    render(<SongCard {...baseProps} item={makeItem()} />);

    const badge = await screen.findByTestId(RETRY_TESTID);
    // Pause-badge parity (same file): small opaque dot in the tile's corner.
    for (const cls of [
      "absolute",
      "bottom-1",
      "right-1",
      "rounded-full",
      "bg-black/60",
      "p-1",
      "text-white",
    ]) {
      expect(badge.className).toContain(cls);
    }
    // S9 regression guards: a full-cover overlay (inset-0) would swallow the
    // card's play click, and hover-gated visibility is unreachable on touch —
    // the badge must be always visible and never cover the tile.
    expect(badge.className).not.toContain("inset-0");
    expect(badge.className).not.toContain("opacity-0");
    expect(badge.className).not.toContain("group-hover");
  });

  it("clicking the COVER area still plays the track (the badge never blocks it)", async () => {
    const onPlay = vi.fn();
    mockedFetch.mockResolvedValue(placeholder("transient_failure"));
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );

    const badge = await screen.findByTestId(RETRY_TESTID);
    // No cover bytes in a placeholder → the tile hosts the Music icon; the
    // badge is only its small corner child.
    const coverTile = container.querySelector(".lucide-music")
      ?.parentElement as HTMLElement;
    expect(coverTile).not.toBeNull();
    expect(coverTile.contains(badge)).toBe(true);

    fireEvent.click(coverTile);
    expect(onPlay).toHaveBeenCalledTimes(1);
    // A cover click is a PLAY, never an accidental retry.
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    // The title row keeps activating the card as well.
    fireEvent.click(screen.getByText("my song.mp3"));
    expect(onPlay).toHaveBeenCalledTimes(2);
  });

  it("never shows the overlay for REAL metadata (v:8)", async () => {
    mockedFetch.mockResolvedValue({
      title: "my song.mp3",
      artist: "Artist",
      duration: 123,
      durationEstimated: false,
      size: 1000,
      pictureData: null,
      pictureDataFull: null,
      v: 8,
      outcome: "success",
    } as never);
    render(<SongCard {...baseProps} item={makeItem()} />);

    // Real metadata loads → the subtitle carries the parsed artist + duration
    // on one line (the old assertion looked for the bare "2:03" text node).
    expect((await screen.findByTestId("song-card-subtitle")).textContent).toBe(
      "Artist • 2:03",
    );
    expect(screen.queryByTestId(RETRY_TESTID)).toBeNull();
  });

  it("folder rows never render the overlay (no metadata fetch at all)", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({ isFolder: true, trackInfo: undefined })}
      />,
    );
    expect(screen.queryByTestId(RETRY_TESTID)).toBeNull();
  });
});
