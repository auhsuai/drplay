// @vitest-environment jsdom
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
import type { MockInstance } from "vitest";
import { PremiumCard } from "./PremiumCard";
import { getTrackMetadata } from "../../../utils/metadata";
import type { Track } from "../../../types";

// react-i18next has no initialized instance in this test env; stub the hook so
// a missing artist resolves to the key (deterministic, no i18n bootstrap).
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) =>
      typeof fallback === "string" ? fallback : key,
  }),
  // Defensive: any transitive src/i18n import calls i18n.use(initReactI18next).
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("../../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
  // Mirrors src/utils/metadata/constants.ts — PremiumCard's guard compares the
  // fetched/initial artist against this exact literal.
  UNKNOWN_ARTIST: "Unknown Artist",
}));

vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

const { rehydrateFullPictureMock } = vi.hoisted(() => ({
  rehydrateFullPictureMock: vi.fn(),
}));

vi.mock("../../../utils/metadata/cache", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/metadata/cache")>();
  return {
    ...actual,
    rehydrateFullPictureFromIdb: rehydrateFullPictureMock,
  };
});

import { captureError } from "../../../utils/errorLog";

const mockedFetch = vi.mocked(getTrackMetadata);
const mockedCaptureError = vi.mocked(captureError);

function makeTrack(over: Partial<Track> = {}): Track {
  return {
    id: "track-1",
    title: "My Song",
    artist: "",
    streamUrl: "",
    size: 1000,
    originalName: "my song.mp3",
    ...over,
  };
}

function baseProps(over: Partial<Parameters<typeof PremiumCard>[0]> = {}) {
  return {
    track: makeTrack(),
    onPlay: () => {},
    token: "tok",
    ...over,
  };
}

describe("PremiumCard metadata render", () => {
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

  it("debounces metadata loading: no fetch on mount, fetch after ~150ms", async () => {
    render(<PremiumCard {...baseProps()} />);
    // The fetch must NOT fire immediately — metadata loads queue behind the
    // app-wide fetch semaphore and every scroll-hover of the card would
    // otherwise start a full range-fetch cycle.
    expect(mockedFetch).not.toHaveBeenCalled();
    await screen.findByText("Fetched Title");
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("renders fetched title and artist from metadata", async () => {
    const { container } = render(<PremiumCard {...baseProps()} />);
    await screen.findByText("Fetched Title");
    expect(mockedFetch).toHaveBeenCalledWith(
      "track-1",
      "tok",
      1000,
      "my song.mp3",
      expect.any(Object),
      false,
      // B5: a card is a viewport consumer.
      "viewport",
    );
    expect(container.querySelector("img")).toBeNull();
  });

  it("shows fallback placeholder when no cover data resolves", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    const { container } = render(<PremiumCard {...baseProps()} />);
    await screen.findByText("Fetched Title");
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("PremiumCard blob cover URL (picture bytes, no drplay://)", () => {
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
    rehydrateFullPictureMock.mockReset();
    rehydrateFullPictureMock.mockResolvedValue(null);
    mockedFetch.mockResolvedValue(metadataWithPicture());
    createObjectURLSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-premium-cover");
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

  it("renders the cover from a blob URL built with the picture bytes (lazy + async decoding)", async () => {
    const { container } = render(<PremiumCard {...baseProps()} />);
    const img = await screen.findByAltText("Fetched Title");

    expect(img.getAttribute("src")).toMatch(/^blob:/);
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
    expect(container.querySelector(".lucide-music")).toBeNull();
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
  });

  it("drops to the Music icon when the blob image errors (corrupt bytes — no throw)", async () => {
    const { container } = render(<PremiumCard {...baseProps()} />);
    const img = await screen.findByAltText("Fetched Title");
    expect(img.getAttribute("src")).toBe("blob:mock-premium-cover");

    expect(() => fireEvent.error(img)).not.toThrow();

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".lucide-music")).not.toBeNull();
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
  });

  it("prefers the full-resolution picture (pictureDataFull) over the thumb for the blob", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureDataFull: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      pictureFormat: "image/jpeg",
    } as never);
    const { container } = render(<PremiumCard {...baseProps()} />);
    const img = await screen.findByAltText("Fetched Title");

    expect(img.getAttribute("src")).toMatch(/^blob:/);
    // The blob must be built from the FULL bytes (8), not the thumb (4) —
    // the HomeTab card cover quality fix is about WHICH byte set feeds it.
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.size).toBe(8);
    expect(blobArg.type).toBe("image/jpeg");
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".lucide-music")).toBeNull();
  });

  it("uses the full picture's own format (pictureFullFormat) for the blob MIME", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureDataFull: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      pictureFormat: "image/jpeg",
      pictureFullFormat: "image/webp",
    } as never);
    render(<PremiumCard {...baseProps()} />);
    const img = await screen.findByAltText("Fetched Title");

    expect(img.getAttribute("src")).toMatch(/^blob:/);
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg.size).toBe(8);
    expect(blobArg.type).toBe("image/webp");
  });

  it("full surface triggers one forced refetch for thumb-only metadata, then falls back to the thumb", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureDataFull: null,
      pictureFormat: "image/png",
    } as never);
    const { container } = render(<PremiumCard {...baseProps()} />);
    const img = await screen.findByAltText("Fetched Title");

    expect(img.getAttribute("src")).toMatch(/^blob:/);
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.size).toBe(4);
    expect(blobArg.type).toBe("image/png");
    expect(container.querySelector(".lucide-music")).toBeNull();
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(mockedFetch.mock.calls[1]?.[5]).toBe(true);
    expect(rehydrateFullPictureMock).toHaveBeenCalled();
  });

  it("creates exactly one blob URL from the picture bytes and revokes it on unmount", async () => {
    const { unmount } = render(<PremiumCard {...baseProps()} />);
    await screen.findByAltText("Fetched Title");
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.type).toBe("image/png");
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLSpy).not.toHaveBeenCalled();

    unmount();
    await flushMicrotasks();

    // New contract (B05-2): the hook owns the blob URL it created and revokes
    // it once the <img> no longer references it — Tauri/WebView2 never unloads
    // the page, so an unrevoked URL would pin its bytes until the app closes.
    expect(revokeObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:mock-premium-cover");
  });
});

// D22: UNKNOWN_ARTIST is the metadata layer's placeholder LITERAL, never UI
// copy — the card must render t("unknown_artist") instead, both when the track
// arrives with the literal and when the fetched metadata carries it.
describe("PremiumCard never renders the metadata UNKNOWN_ARTIST literal (D22)", () => {
  function metadata(artist: string): never {
    return {
      title: "Fetched Title",
      artist,
      duration: 0,
      pictureData: null,
      pictureFormat: undefined,
      v: 8,
    } as never;
  }

  beforeEach(() => {
    mockedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it.each(["", "Unknown Artist"])(
    "keeps the i18n label (initial artist %j, fetched artist 'Unknown Artist')",
    async (initialArtist) => {
      mockedFetch.mockResolvedValue(metadata("Unknown Artist"));
      render(
        <PremiumCard
          {...baseProps({ track: makeTrack({ artist: initialArtist }) })}
        />,
      );

      await screen.findByText("Fetched Title");
      expect(screen.getByText("unknown_artist")).not.toBeNull();
      expect(screen.queryByText("Unknown Artist")).toBeNull();
    },
  );

  it("a real artist still wins over the placeholder label", async () => {
    mockedFetch.mockResolvedValue(metadata("Fetched Artist"));
    render(
      <PremiumCard
        {...baseProps({ track: makeTrack({ artist: "Unknown Artist" }) })}
      />,
    );

    expect(await screen.findByText("Fetched Artist")).not.toBeNull();
    expect(screen.queryByText("Unknown Artist")).toBeNull();
  });
});

describe("PremiumCard metadata rejection handling (abort-skip + captureError)", () => {
  function deferredRejectable() {
    let resolve!: (value: never) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<never>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  beforeEach(() => {
    mockedFetch.mockReset();
    mockedCaptureError.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("calls captureError with module context when metadata fetch rejects while mounted (no unhandled rejection)", async () => {
    mockedFetch.mockRejectedValue(new Error("boom"));

    render(<PremiumCard {...baseProps()} />);

    await waitFor(() => {
      expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    });
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "PremiumCard",
        message: expect.stringContaining(
          "metadata-load-failed",
        ) as unknown as string,
      }),
    );
  });

  it("skips captureError when the fetch rejects after unmount (deliberate cleanup abort)", async () => {
    const d = deferredRejectable();
    mockedFetch.mockImplementationOnce(() => d.promise);

    const { unmount } = render(<PremiumCard {...baseProps()} />);
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });

    unmount();
    cleanup();

    await act(async () => {
      d.reject(new Error("aborted"));
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockedCaptureError).not.toHaveBeenCalled();
  });
});

describe("PremiumCard pin badge", () => {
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

  it("renders the Pin badge in the cover's top-right corner when pinned", () => {
    const { container } = render(
      <PremiumCard {...baseProps({ isPinned: true })} />,
    );

    const badge = screen.getByTestId("pin-badge");
    expect(badge.className).toContain("absolute");
    expect(badge.className).toContain("top-2");
    expect(badge.className).toContain("right-2");
    expect(badge.className).toContain("pointer-events-none");
    expect(badge.className).toContain("bg-black/60");
    expect(badge.className).toContain("rounded-full");
    expect(badge.className).toContain("p-0.5");
    const cover = container.querySelector(".aspect-square");
    expect(cover).not.toBeNull();
    expect(cover?.contains(badge)).toBe(true);
  });

  it("omits the Pin badge when unpinned and removes it when isPinned turns false", () => {
    const { rerender } = render(
      <PremiumCard {...baseProps({ isPinned: true })} />,
    );
    expect(screen.getByTestId("pin-badge")).toBeTruthy();

    rerender(<PremiumCard {...baseProps({ isPinned: false })} />);
    expect(screen.queryByTestId("pin-badge")).toBeNull();
  });

  it("omits the Pin badge by default", () => {
    render(<PremiumCard {...baseProps()} />);
    expect(screen.queryByTestId("pin-badge")).toBeNull();
  });
});

describe("PremiumCard keyboard card navigation setting", () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("ON: card is tabbable and Enter/click play", () => {
    const onPlay = vi.fn();
    render(<PremiumCard {...baseProps({ onPlay })} />);
    const card = screen.getByRole("button");
    expect(card.getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.click(card);
    expect(onPlay).toHaveBeenCalledTimes(2);
  });

  it("OFF: card leaves the tab order, ignores Enter/Space, still plays on click", () => {
    localStorage.setItem("drplay_keyboard_card_navigation", "false");
    const onPlay = vi.fn();
    render(<PremiumCard {...baseProps({ onPlay })} />);
    const card = screen.getByRole("button");
    expect(card.getAttribute("tabindex")).toBe("-1");
    expect(card.getAttribute("data-keyboard-card-nav")).toBe("off");
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onPlay).not.toHaveBeenCalled();
    fireEvent.click(card);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });
});

describe("PremiumCard Telegram metadata guard", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });
  afterEach(() => {
    cleanup();
  });

  it("never calls Drive metadata for a Telegram track even with a token", async () => {
    render(
      <PremiumCard
        {...baseProps({
          track: makeTrack({
            id: "-1001:7",
            title: "TG Song",
            source: "telegram",
            streamUrl: "",
          }),
        })}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});
