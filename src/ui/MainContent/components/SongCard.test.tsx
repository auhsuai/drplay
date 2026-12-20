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
  within,
} from "@testing-library/react";
import { SongCard } from "./SongCard";
import { LIST_DATE_TRACK, LIST_SIZE_TRACK } from "./listColumnLayout";
import { getTrackMetadata } from "../../../utils/metadata";
import type { MockInstance } from "vitest";
import type { DriveItem } from "../../../types";

vi.mock("../../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
}));

// react-i18next has no initialized instance in the node test env (i18n.ts
// touches localStorage at import time), so stub useTranslation to return the
// fallback passed to t(), matching every other component test in the repo.
// initReactI18next is stubbed too: the real src/i18n module (pulled in
// transitively via MoreMenu → playlists) calls i18n.use(initReactI18next),
// which i18next would reject with "passing an undefined module" otherwise.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    // A string second arg is a fallback; an object is interpolation
    // options (incl. `count`, which picks the _one/_other plural form).
    // Returning the options object for a plural key would make React
    // try to render it — return the key instead, as before.
    t: (key: string, options?: Record<string, unknown> | string) =>
      typeof options === "string" ? options : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const mockedFetch = vi.mocked(getTrackMetadata);

function makeItem(over: Partial<DriveItem> = {}): DriveItem {
  return {
    id: "track-1",
    title: "My Song",
    isFolder: false,
    trackInfo: {
      id: "track-1",
      title: "My Song",
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: "my song.mp3",
    },
    ...over,
  };
}

const baseProps = {
  onPlay: () => {},
  onOpenFolder: () => {},
  token: "tok",
  currentFolderId: "root",
  currentFolderName: "Root",
  folderHistory: [],
  onRefresh: () => {},
};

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
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const img = await screen.findByAltText("my song.mp3");

    expect(img.getAttribute("src")).toMatch(/^blob:/);
    // The blob must be built from the FULL bytes (8), not the thumb (4) —
    // the card cover quality fix is about WHICH byte set feeds the blob.
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.size).toBe(8);
    expect(blobArg.type).toBe("image/jpeg");
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".lucide-music")).toBeNull();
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

describe("SongCard keyboard accessibility (WCAG 2.1.1 Keyboard / WAI-ARIA APG button pattern)", () => {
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

  it('card is an accessible button: role="button" + tabIndex=0', () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const card = container.querySelector(".cursor-pointer");
    expect(card).not.toBeNull();
    expect(card?.getAttribute("role")).toBe("button");
    expect(card?.getAttribute("tabindex")).toBe("0");
  });

  it("Enter on the card activates like a click (track → onPlay)", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );
    const card = container.querySelector(".cursor-pointer") as Element;
    fireEvent.keyDown(card, { key: "Enter" });
    expect(onPlay).toHaveBeenCalledTimes(1);
    const firstCall = onPlay.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected onPlay call");
    expect((firstCall[0] as { id: string }).id).toBe("track-1");
  });

  it("Enter on a folder card opens the folder (onOpenFolder)", () => {
    const onOpenFolder = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({ isFolder: true, trackInfo: undefined })}
        onOpenFolder={onOpenFolder}
      />,
    );
    const card = container.querySelector(".cursor-pointer") as Element;
    fireEvent.keyDown(card, { key: "Enter" });
    expect(onOpenFolder).toHaveBeenCalledTimes(1);
    expect(onOpenFolder).toHaveBeenCalledWith("track-1", "My Song");
  });

  it("Space activates the card and preventDefaults (no page scroll)", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );
    const card = container.querySelector(".cursor-pointer") as Element;
    expect(fireEvent.keyDown(card, { key: " " })).toBe(false);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("in selection mode Enter toggles selection (onToggleSelection)", () => {
    const onToggleSelection = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isSelectionMode
        onToggleSelection={onToggleSelection}
      />,
    );
    const card = container.querySelector(".cursor-pointer") as Element;
    fireEvent.keyDown(card, { key: "Enter" });
    expect(onToggleSelection).toHaveBeenCalledTimes(1);
    expect(onToggleSelection).toHaveBeenCalledWith("track-1");
  });

  it("does not activate when keydown bubbles from a focused child (e.g. menu button)", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );
    const titleEl = container.querySelector("h3") as Element;
    fireEvent.keyDown(titleEl, { key: "Enter" });
    expect(onPlay).not.toHaveBeenCalled();
  });
});

describe("SongCard MoreMenu WAI-ARIA APG menu button pattern", () => {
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

  const triggerButton = (): HTMLButtonElement | null =>
    document.querySelector("button");

  it('trigger has aria-haspopup="menu" and aria-expanded="false" while closed', () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    const trigger = triggerButton();
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
  });

  it('opens a dropdown with role="menu" and sets aria-expanded="true"', () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    fireEvent.click(triggerButton() as Element);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    expect(triggerButton()?.getAttribute("aria-expanded")).toBe("true");
  });

  it('Escape closes the menu and resets aria-expanded to "false"', () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    fireEvent.click(triggerButton() as Element);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    expect(triggerButton()?.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("SongCard context menu closes after Download file (forceOpen path)", () => {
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

  it("closes the right-click menu after Download file while the dialog stays open", () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const card = container.querySelector(".cursor-pointer") as Element;
    expect(card).not.toBeNull();

    fireEvent.contextMenu(card);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("menuitem", { name: "menu.download" }));

    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    // The dialog's name field is pre-filled with the track name.
    expect(screen.getByRole("textbox")).toHaveValue("My Song - common.unknown");
  });
});

describe("SongCard navigate/locate highlight flash (single on→off cycle)", () => {
  const originalScrollIntoView = (
    Element.prototype.scrollIntoView as
      ((options?: ScrollIntoViewOptions) => void) | undefined
  )?.bind(Element.prototype);
  // jsdom WebIDL brand-checks `this` on getBoundingClientRect — binding it
  // (the lint-recommended fix) breaks every restore/instance call, so the
  // raw prototype reference is kept on purpose.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;

  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    vi.useFakeTimers();
    // jsdom does not implement scrollIntoView (logs "Not implemented") — stub it.
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: originalScrollIntoView,
    });
    Object.defineProperty(Element.prototype, "getBoundingClientRect", {
      configurable: true,
      writable: true,
      value: originalGetBoundingClientRect,
    });
    cleanup();
  });

  const flashCard = (container: HTMLElement): HTMLDivElement | null =>
    container.querySelector<HTMLDivElement>(".p-3");

  const FLASH_ON_CLASS = "bg-white dark:bg-[#383a40]";
  const FLASH_OFF_CLASS = "bg-[#F8F9FA] dark:bg-[#202124]";

  it("flashes ON once on highlight, then OFF after one cycle, never re-toggling", async () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );

    const card = flashCard(container);
    expect(card).not.toBeNull();
    // (a) highlight color applied immediately after render
    expect(card?.className).toContain(FLASH_ON_CLASS);

    // (b) back to normal once the single flash duration elapses
    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(card?.className).not.toContain(FLASH_ON_CLASS);
    expect(card?.className).toContain(FLASH_OFF_CLASS);

    // (c) stays off — no further toggle (the old 7×@300ms loop blinked again here)
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(card?.className).not.toContain(FLASH_ON_CLASS);
    expect(card?.className).toContain(FLASH_OFF_CLASS);
  });

  it("bumping highlightTrigger re-runs a single flash", async () => {
    const { container, rerender } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    const card = flashCard(container) as HTMLDivElement;
    expect(card.className).toContain(FLASH_ON_CLASS);
    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(card.className).not.toContain(FLASH_ON_CLASS);

    rerender(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={2}
      />,
    );
    expect(card.className).toContain(FLASH_ON_CLASS);
    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(card.className).not.toContain(FLASH_ON_CLASS);
  });

  it("re-render with unchanged highlight props does not re-trigger the flash", async () => {
    const { container, rerender } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    const card = flashCard(container) as HTMLDivElement;
    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(card.className).not.toContain(FLASH_ON_CLASS);

    rerender(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    expect(card.className).not.toContain(FLASH_ON_CLASS);
  });

  it("scrolls into view only when the card is off-screen", async () => {
    // Binding would strip the MockInstance API (.mock/.mockClear) — the
    // prototype reference is kept raw on purpose (the beforeEach stub owns it).
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const scrollIntoView = Element.prototype.scrollIntoView as ReturnType<
      typeof vi.fn
    >;
    // off-screen (jsdom default rect is 0,0 — above the header band) → scroll
    render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    cleanup();

    // fully visible (inside header/player window band) → no scroll, still flashes
    scrollIntoView.mockClear();
    Object.defineProperty(Element.prototype, "getBoundingClientRect", {
      configurable: true,
      writable: true,
      value: () => ({
        x: 0,
        y: 200,
        top: 200,
        bottom: 320,
        left: 0,
        right: 800,
        width: 800,
        height: 120,
        toJSON: () => ({}),
      }),
    });
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    expect(scrollIntoView).not.toHaveBeenCalled();
    const card = flashCard(container) as HTMLDivElement;
    expect(card.className).toContain(FLASH_ON_CLASS);
    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(card.className).not.toContain(FLASH_ON_CLASS);
  });

  it("unmounting mid-flash cancels the pending timer without errors", async () => {
    const { unmount } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        isHighlighted
        highlightTrigger={1}
      />,
    );
    unmount();
    cleanup();
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(true).toBe(true);
  });
});

describe("SongCard now-playing visual distinction (hover-like gray, no lift)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  const cardDiv = (container: HTMLElement): HTMLDivElement | null =>
    container.querySelector<HTMLDivElement>(".p-3");

  it("playing card uses the hover-like gray bg (same as idle hover), not the accent tint (light/dark)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isCurrent />,
    );
    const card = cardDiv(container);
    expect(card).not.toBeNull();
    expect(card?.className).toContain("bg-gray-100 dark:bg-[#2a2b2f]");
    expect(card?.className).not.toContain("bg-brand-primary/10");
    expect(card?.className).not.toContain("bg-[#F8F9FA]");
    expect(card?.className).toContain("shadow-sm");
  });

  it("playing card is NOT lifted in its static state (no standalone -translate-y-1; only the shared group-hover lift survives)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isCurrent />,
    );
    const card = cardDiv(container);
    expect(card?.className).not.toMatch(/(^|\s)-translate-y-1(\s|$)/);
  });

  it("playing card keeps the blue title and blue icon accents (hover-like)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isCurrent />,
    );
    expect(container.querySelector("h3")?.className).toContain(
      "text-brand-text!",
    );
    const iconBox = container.querySelector(".lucide-music")?.parentElement;
    expect(iconBox?.className).toContain("bg-brand-primary/10!");
    expect(iconBox?.className).toContain("text-brand-text!");
  });

  it("idle card keeps the original bg/hover unchanged", () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const card = cardDiv(container);
    expect(card?.className).toContain("bg-[#F8F9FA] dark:bg-[#202124]");
    expect(card?.className).toContain(
      "hover:bg-gray-100 dark:hover:bg-[#2a2b2f]",
    );
    expect(card?.className).not.toContain("bg-brand-primary/10");
  });

  it("selected branch keeps priority and its own classes when selection mode is on", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isSelected isSelectionMode />,
    );
    const card = cardDiv(container);
    expect(card?.className).toContain(
      "bg-brand-primary/10 dark:bg-brand-primary/20 hover:bg-brand-primary/20 dark:hover:bg-brand-primary/30",
    );
    expect(card?.className).not.toContain("hover:bg-white");
  });
});

describe("SongCard size display uses shared formatBytes semantics (subtitle → dedicated column)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  // The size display moved from the subtitle (meta.size, gated on the async
  // metadata load) to the dedicated Size column (item.size, always visible).
  // The shared formatBytes semantics must survive the move.
  const renderWithSize = (size: number, duration = 123) => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration,
      size,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    return render(<SongCard {...baseProps} item={makeItem({ size })} />);
  };

  it('size 0 → shows "0 B" in the column (old formatSize returned "0 MB")', async () => {
    renderWithSize(0, 0);
    expect(await screen.findByText("0 B")).not.toBeNull();
    // No artist + unknown (0) duration → the row has NO subtitle line at all
    // now that the old "–" placeholder is gone. Waiting on the debounced fetch
    // first proves this assertion runs after the metadata load.
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("song-card-subtitle")).toBeNull();
    expect(screen.queryByText("00:00:00")).toBeNull();
  });

  it("real metadata duration renders formatted (no regression)", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 123,
      durationEstimated: false,
      size: 500 * 1024,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    render(<SongCard {...baseProps} item={makeItem({ size: 500 * 1024 })} />);
    expect(await screen.findByText("2:03")).not.toBeNull();
    expect(screen.queryByText("–")).toBeNull();
  });

  it("estimated duration does not render a fake subtitle (no dash placeholder)", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      durationEstimated: true,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    render(<SongCard {...baseProps} item={makeItem({ size: 0 })} />);
    // Proven load BEFORE asserting absence — the old code rendered "–" here.
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("song-card-subtitle")).toBeNull();
    expect(screen.queryByText("–")).toBeNull();
    expect(screen.queryByText("00:00:00")).toBeNull();
  });

  it('500 KB (512000 B) → shows "500 KB", not "0.5 MB"', async () => {
    renderWithSize(500 * 1024);
    expect(await screen.findByText("500 KB")).not.toBeNull();
    expect(screen.queryByText("0.5 MB")).toBeNull();
  });

  it('5 MB → shows "5 MB", not "5.0 MB" (shared util trims trailing .0)', async () => {
    renderWithSize(5 * 1024 * 1024);
    expect(await screen.findByText("5 MB")).not.toBeNull();
    expect(screen.queryByText("5.0 MB")).toBeNull();
  });

  it('1.5 MB (1536 KB) → shows "1.5 MB" (fraction digits preserved for non-whole units)', async () => {
    renderWithSize(1536 * 1024);
    expect(await screen.findByText("1.5 MB")).not.toBeNull();
  });

  it("a metadata size that disagrees with the listing size is ignored (column reads item.size)", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      durationEstimated: true,
      size: 4096,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    render(<SongCard {...baseProps} item={makeItem({ size: 8192 })} />);
    expect(await screen.findByText("8 KB")).not.toBeNull();
    expect(screen.queryByText("4 KB")).toBeNull();
  });
});

// The subtitle is the card's ONLY artist surface before playback: the artist
// used to reach the queue entry on click (onPlay) but never the row, so a file
// whose metadata knew both artist and duration still showed the duration alone.
// New rule — one line built from the halves that are actually known:
//   artist • duration | artist | duration | (nothing at all)
// A 0/estimated duration is UNKNOWN (never "–" / "00:00:00"), and a
// whitespace-only artist is treated as absent.
describe("SongCard subtitle (artist + duration)", () => {
  const SUBTITLE_TESTID = "song-card-subtitle";

  beforeEach(() => {
    mockedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  // No `v` → a REAL parse (see useSongCardMetadata: only v>=9 marks a
  // placeholder), so `loaded` is true unless a test passes v: 9.
  function metadata(over: Record<string, unknown>): never {
    return {
      title: "Fetched Title",
      artist: null,
      duration: 0,
      durationEstimated: false,
      size: 1000,
      pictureData: null,
      pictureFormat: undefined,
      ...over,
    } as never;
  }

  function renderFile(meta: Record<string, unknown>, trackArtist = "") {
    mockedFetch.mockResolvedValue(metadata(meta));
    const track = makeItem().trackInfo as NonNullable<DriveItem["trackInfo"]>;
    return render(
      <SongCard
        {...baseProps}
        item={makeItem({ trackInfo: { ...track, artist: trackArtist } })}
      />,
    );
  }

  // The card debounces metadata by 150ms. For a NEGATIVE assertion the load
  // has to be proven complete first, otherwise "no subtitle" would pass just
  // because nothing has rendered yet.
  async function waitForMetadataLoad() {
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("renders artist • duration when metadata knows both", async () => {
    renderFile({ artist: "Artist A", duration: 125 });
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("Artist A • 2:05");
    // Typography of the old duration-only line is preserved.
    const text = subtitle.querySelector("span");
    for (const cls of ["text-[11px]", "font-medium", "tracking-wide"]) {
      expect(text?.className).toContain(cls);
    }
  });

  it("renders the artist alone when the duration is unknown (estimated)", async () => {
    renderFile({ artist: "Artist A", duration: 0, durationEstimated: true });
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("Artist A");
    expect(screen.queryByText("–")).toBeNull();
    expect(screen.queryByText("00:00:00")).toBeNull();
  });

  it("renders the duration alone when there is no artist", async () => {
    renderFile({ artist: null, duration: 125 }, "");
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("2:05");
  });

  it("renders no subtitle line at all when neither half is known", async () => {
    renderFile({ artist: null, duration: 0 });
    await waitForMetadataLoad();
    expect(screen.queryByTestId(SUBTITLE_TESTID)).toBeNull();
    expect(screen.queryByText("–")).toBeNull();
    expect(screen.queryByText("00:00:00")).toBeNull();
  });

  it("never shows placeholder metadata (v:9) as a subtitle", async () => {
    renderFile({ artist: "Unknown Artist", duration: 125, v: 9 });
    await waitForMetadataLoad();
    expect(screen.queryByTestId(SUBTITLE_TESTID)).toBeNull();
    expect(screen.queryByText("Unknown Artist")).toBeNull();
    expect(screen.queryByText("2:05")).toBeNull();
  });

  it("falls back to trackInfo.artist when the metadata artist is whitespace", async () => {
    renderFile({ artist: "   ", duration: 125 }, "Fallback");
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("Fallback • 2:05");
  });

  it("treats a whitespace-only artist with no fallback as no artist", async () => {
    renderFile({ artist: "   ", duration: 125 }, "");
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("2:05");
  });

  it("falls back to trackInfo.artist when the metadata artist is null", async () => {
    renderFile({ artist: null, duration: 125 }, "Fallback");
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("Fallback • 2:05");
  });

  it("folder rows keep the folders subtitle and never get a file subtitle", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          title: "My Folder",
          isFolder: true,
          trackInfo: undefined,
        })}
      />,
    );
    expect(screen.getByText("drive.folders")).not.toBeNull();
    expect(screen.queryByTestId(SUBTITLE_TESTID)).toBeNull();
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});

// Trash-parity icon set for the Drive list: video files render the inline
// film SVG (same artwork TrashItemRow ships), music files keep Music, folders
// keep Folder, and cover art still wins over every icon.
describe("SongCard video icon (film, Trash parity)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it.each(["movie.mkv", "clip.mp4"])(
    "renders the film SVG with rect artwork for %s",
    (name) => {
      const { container } = render(
        <SongCard
          {...baseProps}
          item={makeItem({
            trackInfo: {
              ...makeItem().trackInfo,
              originalName: name,
            } as NonNullable<DriveItem["trackInfo"]>,
          })}
        />,
      );
      const film = container.querySelector("svg.lucide-film");
      expect(film).not.toBeNull();
      expect(film?.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(film?.querySelector("rect")).not.toBeNull();
    },
  );

  it("keeps Music for song.mp3 (no film icon)", () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    expect(container.querySelector("svg.lucide-film")).toBeNull();
    expect(container.querySelector(".lucide-music")).not.toBeNull();
  });

  it("keeps Music for an extension-less non-folder", () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          trackInfo: {
            ...makeItem().trackInfo,
            originalName: "extensionless",
          } as NonNullable<DriveItem["trackInfo"]>,
        })}
      />,
    );
    expect(container.querySelector("svg.lucide-film")).toBeNull();
    expect(container.querySelector(".lucide-music")).not.toBeNull();
  });

  it("folders keep the Folder icon (no film)", () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({ isFolder: true, trackInfo: undefined })}
      />,
    );
    expect(container.querySelector("svg.lucide-film")).toBeNull();
    expect(container.querySelector(".lucide-folder")).not.toBeNull();
  });

  it("cover art still wins over the film icon", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureFormat: "image/png",
    } as never);
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          trackInfo: {
            ...makeItem().trackInfo,
            originalName: "movie.mkv",
          } as NonNullable<DriveItem["trackInfo"]>,
        })}
      />,
    );
    await screen.findByAltText("movie.mkv");
    expect(container.querySelector("svg.lucide-film")).toBeNull();
    expect(container.querySelector("img")).not.toBeNull();
    // The full filename (with .mkv) is the displayed title, and the ID3
    // title still does not replace it.
    expect(screen.getByText("movie.mkv")).not.toBeNull();
    expect(screen.queryByText("Fetched Title")).toBeNull();
  });
});

// Date column: every row (folders included) renders its real modifiedTime in
// a dedicated column; missing/malformed timestamps render "—", never a
// fabricated date (same policy as TrashItemRow.formatDeletedDate).
describe("SongCard date column", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders the real modifiedTime via the same zero-padded locale expression", () => {
    const raw = "2026-03-01T12:34:56.000Z";
    const expected = new Date(raw).toLocaleDateString(undefined, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    const { container } = render(
      <SongCard {...baseProps} item={makeItem({ modifiedTime: raw })} />,
    );
    expect(screen.getByText(expected)).not.toBeNull();
    // The date lives in the shared Date track (LIST_DATE_TRACK), so header and
    // row stay in lockstep — assert the token's own class string, not a raw
    // arbitrary-value selector.
    const dateCells = Array.from(container.querySelectorAll("span")).filter(
      (el) => el.className.includes(LIST_DATE_TRACK.split(" ")[1] ?? ""),
    );
    expect(dateCells).toHaveLength(1);
    expect(dateCells[0]?.textContent).toBe(expected);
  });

  it("zero-pads single-digit day and month (01/03, not 1/3)", () => {
    const raw = "2026-03-01T12:00:00.000Z";
    render(<SongCard {...baseProps} item={makeItem({ modifiedTime: raw })} />);

    const date = new Date(raw);
    const padded = date.toLocaleDateString(undefined, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    const unpadded = date.toLocaleDateString();
    expect(padded).not.toBe(unpadded);
    expect(screen.getByText(padded)).not.toBeNull();
    expect(screen.queryByText(unpadded)).toBeNull();
  });

  it("folders show their real modifiedTime too", () => {
    const raw = "2026-02-15T08:00:00.000Z";
    const expected = new Date(raw).toLocaleDateString(undefined, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          modifiedTime: raw,
        })}
      />,
    );
    expect(screen.getByText(expected)).not.toBeNull();
  });

  it('missing modifiedTime renders "—" (never fabricates a date)', () => {
    render(<SongCard {...baseProps} item={makeItem({})} />);
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(1);
  });

  it('malformed modifiedTime renders "—"', () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({ modifiedTime: "not-a-date" })}
      />,
    );
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(1);
  });

  it("renders a Telegram track's modifiedTime in the Date column", () => {
    const raw = "2025-04-05T10:20:30.000Z";
    const expected = new Date(raw).toLocaleDateString(undefined, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "-1001:42",
          title: "TG Song",
          modifiedTime: raw,
          sourceKind: "telegram",
          trackInfo: {
            id: "-1001:42",
            title: "TG Song",
            artist: "Artist",
            streamUrl: "",
            source: "telegram",
            originalName: "tg.mp3",
            modifiedTime: raw,
          },
        })}
      />,
    );
    const dateCells = Array.from(container.querySelectorAll("span")).filter(
      (el) => el.className.includes(LIST_DATE_TRACK.split(" ")[1] ?? ""),
    );
    expect(dateCells).toHaveLength(1);
    expect(dateCells[0]?.textContent).toBe(expected);
  });

  it('renders "—" for a Telegram track without modifiedTime', () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "-1001:43",
          title: "TG Undated",
          sourceKind: "telegram",
          trackInfo: {
            id: "-1001:43",
            title: "TG Undated",
            artist: "Artist",
            streamUrl: "",
            source: "telegram",
            originalName: "tg2.mp3",
          },
        })}
      />,
    );
    const dateCells = Array.from(container.querySelectorAll("span")).filter(
      (el) => el.className.includes(LIST_DATE_TRACK.split(" ")[1] ?? ""),
    );
    expect(dateCells).toHaveLength(1);
    expect(dateCells[0]?.textContent).toBe("—");
  });

  it("memo: rerender with same id + changed modifiedTime updates the rendered date", () => {
    const old = "2026-01-01T00:00:00.000Z";
    const changed = "2026-06-15T00:00:00.000Z";
    const dateOpts = {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    } as const;
    const { rerender } = render(
      <SongCard {...baseProps} item={makeItem({ modifiedTime: old })} />,
    );
    expect(
      screen.getByText(new Date(old).toLocaleDateString(undefined, dateOpts)),
    ).toBeTruthy();
    rerender(
      <SongCard {...baseProps} item={makeItem({ modifiedTime: changed })} />,
    );
    expect(
      screen.getByText(
        new Date(changed).toLocaleDateString(undefined, dateOpts),
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText(new Date(old).toLocaleDateString(undefined, dateOpts)),
    ).toBeNull();
  });
});

// Size column: driven by the listing's item.size (number), independent of the
// async metadata load — the subtitle no longer shows a size at all (the user
// moved size out of the subtitle into its own column).
describe("SongCard size column", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders formatBytes(item.size) for a numeric size", () => {
    render(
      <SongCard {...baseProps} item={makeItem({ size: 5 * 1024 * 1024 })} />,
    );
    expect(screen.getByText("5 MB")).not.toBeNull();
  });

  it("renders formatBytes for 0-byte files (0 B, not an em dash)", () => {
    render(<SongCard {...baseProps} item={makeItem({ size: 0 })} />);
    expect(screen.getByText("0 B")).not.toBeNull();
  });

  it('folders and missing size render "—" in the shared Size track', () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          size: undefined,
        })}
      />,
    );
    // Size cell identified via the shared LIST_SIZE_TRACK width token so a
    // future track change does not silently break this assertion.
    const sizeWidth = LIST_SIZE_TRACK.split(" ")[0] ?? "";
    const sizeCells = Array.from(container.querySelectorAll("span")).filter(
      (el) =>
        el.className.includes(sizeWidth) && el.className.includes("text-right"),
    );
    expect(sizeCells).toHaveLength(1);
    expect(sizeCells[0]?.textContent).toBe("—");
  });

  it("a file with missing size renders — as well (no fabricated 0 B)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem({ size: undefined })} />,
    );
    const sizeWidth = LIST_SIZE_TRACK.split(" ")[0] ?? "";
    const sizeCells = Array.from(container.querySelectorAll("span")).filter(
      (el) =>
        el.className.includes(sizeWidth) && el.className.includes("text-right"),
    );
    expect(sizeCells).toHaveLength(1);
    expect(sizeCells[0]?.textContent).toBe("—");
  });

  it("subtitle no longer contains a size (duration only when metadata loads)", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 123,
      durationEstimated: false,
      size: 4096,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    render(<SongCard {...baseProps} item={makeItem({ size: 4096 })} />);
    expect(await screen.findByText("2:03")).not.toBeNull();
    // The duration-only subtitle must not grow a size segment next to it.
    // ("4 KB" appears exactly once — in the dedicated Size column.)
    expect(screen.getAllByText("4 KB")).toHaveLength(1);
  });
});

// Virtual root ("Root Folders") rows are folder navigation targets with no
// date/size — the header is already hidden there, so the two "—" placeholders
// would float with no header above them. hideColumns drops both cells and
// nothing else.
describe("SongCard hideColumns (virtual root rows)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("omits the date and size cells (no — placeholders) while keeping title and subtitle", () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          title: "My Root",
          isFolder: true,
          trackInfo: undefined,
        })}
        hideColumns
      />,
    );

    // Both column tracks are gone.
    const dateWidth = LIST_DATE_TRACK.split(" ")[1] ?? "";
    const sizeWidth = LIST_SIZE_TRACK.split(" ")[0] ?? "";
    const cells = Array.from(container.querySelectorAll("span"));
    expect(cells.filter((el) => el.className.includes(dateWidth))).toHaveLength(
      0,
    );
    expect(
      cells.filter(
        (el) =>
          el.className.includes(sizeWidth) &&
          el.className.includes("text-right"),
      ),
    ).toHaveLength(0);
    // No dash placeholders anywhere in the row.
    expect(screen.queryAllByText("—")).toHaveLength(0);

    // The row still renders its identity + folder subtitle.
    expect(screen.getByText("My Root")).not.toBeNull();
    expect(screen.getByText("drive.folders")).not.toBeNull();
  });

  it("still renders both columns by default (hideColumns omitted)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem({ modifiedTime: undefined })} />,
    );
    const dateWidth = LIST_DATE_TRACK.split(" ")[1] ?? "";
    expect(
      Array.from(container.querySelectorAll("span")).filter((el) =>
        el.className.includes(dateWidth),
      ),
    ).toHaveLength(1);
    // Missing date/size → the two placeholders are present again.
    expect(screen.getAllByText("—")).toHaveLength(2);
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

describe("SongCard watch-progress bar (Recent Files resume position)", () => {
  const WATCH_PROGRESS_TESTID = "song-card-watch-progress";
  const TRACK_TESTID = "song-card-watch-progress-track";
  const FILL_TESTID = "song-card-watch-progress-fill";

  afterEach(() => {
    cleanup();
  });

  it("renders nothing when watchProgress is omitted (My Drive path)", () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    expect(screen.queryByTestId(WATCH_PROGRESS_TESTID)).toBeNull();
  });

  it("renders a 40% filled bar when watchProgress is 40", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const fill = screen.getByTestId(FILL_TESTID);
    expect(fill.style.width).toBe("40%");
  });

  it("is a 3-tier structure: clipper > track background > fill", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const clipper = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const track = screen.getByTestId(TRACK_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);

    // Clipper is the single clipping context; both layers live inside it.
    expect(track.parentElement).toBe(clipper);
    expect(fill.parentElement).toBe(clipper);
    // Exactly one of each — no duplicated layers.
    expect(
      clipper.querySelectorAll(`[data-testid="${TRACK_TESTID}"]`),
    ).toHaveLength(1);
    expect(
      clipper.querySelectorAll(`[data-testid="${FILL_TESTID}"]`),
    ).toHaveLength(1);
  });

  it("reuses the PlayerBar seek-rail class recipe verbatim (not a custom design)", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const clipper = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const track = screen.getByTestId(TRACK_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);

    // SeekRail.tsx:443 — fill clipper.
    expect(clipper.className).toContain("overflow-hidden");
    expect(clipper.className).toContain("pointer-events-none");
    // SeekRail.tsx:355 — rail track tokens (bg-gray-300 / dark:bg-[#2A2A2A]).
    expect(track.className).toContain("bg-gray-300");
    expect(track.className).toContain("dark:bg-[#2A2A2A]");
    // SeekRail.tsx:447 — fill recipe: brand primary, GPU-composited width.
    expect(fill.className).toContain("bg-brand-primary");
    expect(fill.className).toContain("transform-gpu");
    expect(fill.className).toContain("will-change-[width]");
    expect(fill.className).toContain("absolute");
    expect(fill.className).toContain("left-0");
    expect(fill.className).toContain("top-0");
    // The bar's thickness is the layers' own h-1, NOT `h-full`: the clipper is
    // deliberately taller (h-3) so the corner radius renders at full size, and
    // an h-full fill would fill that taller box again.
    expect(fill.className).toContain("h-1");
    // SeekRail.tsx:388/410/429 — flat head, rounded tail.
    expect(fill.className).toContain("rounded-r-sm");
    // NOT the old ad-hoc cyan.
    expect(fill.className).not.toContain("cyan");
    expect(track.className).not.toContain("cyan");
  });

  it("is h-1 like SeekRail's idle rail and thickens on card hover", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const track = screen.getByTestId(TRACK_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);
    // SeekRail.tsx:257-259 — `h-1 transition-[height] hover:h-1.5`; the card
    // itself is the `group`, so the hover half is group-scoped here and lives
    // on the painted layers (the clipper stays h-3 so the curve never shrinks).
    for (const layer of [track, fill]) {
      expect(layer.className).toContain("h-1");
      expect(layer.className).toContain("group-hover:h-1.5");
      expect(layer.className).toContain("transition-[height");
      expect(layer.className).not.toContain("h-0.5");
      expect(layer.className).not.toContain("h-full");
    }
  });

  it("clipper is tall enough to paint the card's real 12px corner (no squeezed radius)", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const clipper = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const innerCard = clipper.parentElement as HTMLElement;

    // The card's own radius (Tailwind `--radius-xl` = 0.75rem) and padding.
    expect(innerCard.className).toContain("rounded-xl");
    expect(innerCard.className).toContain("p-3");
    // Clipper must be at least as tall as the radius it declares, otherwise the
    // corner is clamped to the box height (CSS Backgrounds 3 §4.5) and the bar
    // stops following the card's curve. h-3 = 3 * --spacing(0.25rem) = 0.75rem
    // = the same value as rounded-xl AND as the card's p-3 top padding.
    expect(clipper.className).toContain("h-3");
    expect(clipper.className).toContain("rounded-t-xl");

    // The painted layers must NOT be `inset-0` (that would make the fill as
    // tall as the clipper and defeat the height-independent radius).
    const track = screen.getByTestId(TRACK_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);
    expect(track.className).not.toContain("inset-0");
    expect(fill.className).not.toContain("inset-0");
    // Both anchored to the card's top edge, spanning the full width.
    expect(track.className).toContain("top-0");
    expect(track.className).toContain("inset-x-0");
    expect(fill.className).toContain("top-0");
    expect(fill.className).toContain("left-0");
  });

  it("does not paint anything below the bar (clipper is clipped, not filled)", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const clipper = screen.getByTestId(WATCH_PROGRESS_TESTID);
    // No background on the clipper itself: only its two h-1 children paint,
    // so the remaining 8px are transparent and the card's content is unharmed.
    expect(clipper.className).not.toMatch(/\bbg-/);
    expect(clipper.children).toHaveLength(2);
  });

  it("renders the bar as <div> elements, never <span> (span count contract)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} watchProgress={40} />,
    );
    const bar = screen.getByTestId(WATCH_PROGRESS_TESTID);
    // The existing column tests count span nodes; a span here would break them.
    expect(bar.tagName).toBe("DIV");
    expect(bar.querySelector("span")).toBeNull();
    expect(
      container.querySelectorAll(`[data-testid="${WATCH_PROGRESS_TESTID}"]`)
        .length,
    ).toBe(1);
  });

  it("places the bar INSIDE the lifted inner card, which is relative", () => {
    render(<SongCard {...baseProps} item={makeItem()} watchProgress={40} />);
    const bar = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const innerCard = bar.parentElement;
    expect(innerCard).not.toBeNull();
    // The inner card is the only element carrying these layout classes; the
    // outer wrapper does not lift on hover, so the bar must live inside.
    expect(innerCard?.className).toContain("group-hover:-translate-y-1");
    expect(innerCard?.className).toContain("relative");
    // No clip on the inner card — that would cut the hover shadow.
    expect(innerCard?.className).not.toContain("overflow-hidden");
    // The bar hugs the card's top edge, spanning its exact width.
    expect(bar.className).toContain("top-0");
    expect(bar.className).toContain("inset-x-0");
    expect(bar.className).toContain("pointer-events-none");
    // Rounded-top clip matches the card's own rounded-xl, so nothing spills.
    expect(bar.className).toContain("rounded-t-xl");
    // Sole direct children of the card are the clipper + real content: the bar
    // is not nested inside a text column or the icon tile.
    const directChildren = Array.from(innerCard?.children ?? []);
    expect(directChildren[0]).toBe(bar);
  });

  it("does not intercept clicks on the card (pointer-events-none all the way down)", () => {
    const onPlay = vi.fn();
    render(
      <SongCard
        {...baseProps}
        onPlay={onPlay}
        item={makeItem()}
        watchProgress={40}
      />,
    );
    const bar = screen.getByTestId(WATCH_PROGRESS_TESTID);
    const fill = screen.getByTestId(FILL_TESTID);
    expect(bar.className).toContain("pointer-events-none");
    expect(fill.className).not.toContain("pointer-events-auto");
    // The click still reaches the card's handler (the card root is the
    // role=button wrapper that owns onClick).
    const cardRoot = document.querySelector('div[role="button"]');
    expect(cardRoot).not.toBeNull();
    fireEvent.click(cardRoot as HTMLElement);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("memo: rerender with the same item but a changed watchProgress updates the width", () => {
    const { rerender } = render(
      <SongCard {...baseProps} item={makeItem()} watchProgress={25} />,
    );
    expect(screen.getByTestId(FILL_TESTID).style.width).toBe("25%");

    rerender(<SongCard {...baseProps} item={makeItem()} watchProgress={80} />);
    expect(screen.getByTestId(FILL_TESTID).style.width).toBe("80%");

    // Dropping the prop hides the bar again on a memo hit.
    rerender(<SongCard {...baseProps} item={makeItem()} />);
    expect(screen.queryByTestId(WATCH_PROGRESS_TESTID)).toBeNull();
  });
});

describe("SongCard pin badge overlay", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders a Pin badge in the top-right of the icon tile when pinned", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isPinned />,
    );

    const badge = screen.getByTestId("pin-badge");
    expect(badge.className).toContain("absolute");
    expect(badge.className).toContain("top-1");
    expect(badge.className).toContain("right-1");
    expect(badge.className).toContain("pointer-events-none");
    expect(badge.className).not.toMatch(/\bbg-/);
    expect(badge.className).not.toMatch(/\brounded/);
    expect(badge.className).not.toMatch(/\bp-\d/);
    expect(badge.parentElement?.className).toContain("h-12");
    expect(badge.parentElement?.className).toContain("relative");
    expect(badge.querySelector('path[d="M12 17v5"]')).not.toBeNull();
    // The badge overlays the icon tile, never the bottom-right retry/pause
    // corner.
    expect(badge.className).not.toContain("bottom-");
    expect(
      container.querySelectorAll('[data-testid="pin-badge"]'),
    ).toHaveLength(1);
  });

  it("renders the badge for a pinned folder tile too", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({ isFolder: true, trackInfo: undefined })}
        isPinned
      />,
    );

    expect(screen.getByTestId("pin-badge")).toBeTruthy();
    expect(screen.getByTestId("pin-badge").parentElement?.className).toContain(
      "h-12",
    );
  });

  it("does not render a Pin badge when unpinned", () => {
    render(<SongCard {...baseProps} item={makeItem()} />);
    expect(screen.queryByTestId("pin-badge")).toBeNull();
  });

  it("memo: rerender with the same item but a changed isPinned adds/removes the badge", () => {
    const { rerender } = render(
      <SongCard {...baseProps} item={makeItem()} isPinned />,
    );
    expect(screen.getByTestId("pin-badge")).toBeTruthy();

    rerender(<SongCard {...baseProps} item={makeItem()} isPinned={false} />);
    expect(screen.queryByTestId("pin-badge")).toBeNull();

    rerender(<SongCard {...baseProps} item={makeItem()} isPinned />);
    expect(screen.getByTestId("pin-badge")).toBeTruthy();
  });
});

describe("SongCard root source icon and shared-context play gating", () => {
  it("renders the source icon inside the folder tile for virtual-root rows", () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          sourceKind: "telegram",
        })}
      />,
    );
    const icon = container.querySelector('[data-source="telegram"]');
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".lucide-folder")).toBeNull();
  });

  it("renders google and shared source icons for the other virtual-root rows", () => {
    const google = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          sourceKind: "google",
        })}
      />,
    );
    expect(
      google.container.querySelector('[data-source="google"]'),
    ).not.toBeNull();
    cleanup();
    const shared = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          sourceKind: "shared",
        })}
      />,
    );
    expect(
      shared.container.querySelector('[data-source="shared"]'),
    ).not.toBeNull();
  });

  it("suppresses play in shared context when canDownload is missing or false", () => {
    const onPlay = vi.fn();
    const { container, rerender } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          capabilities: { canDownload: false },
        })}
        onPlay={onPlay}
        sharedContext
      />,
    );
    fireEvent.click(container.querySelector(".cursor-pointer") as Element);
    fireEvent.keyDown(container.querySelector(".cursor-pointer") as Element, {
      key: "Enter",
    });
    expect(onPlay).not.toHaveBeenCalled();

    rerender(
      <SongCard
        {...baseProps}
        item={makeItem({
          capabilities: { canDownload: true },
        })}
        onPlay={onPlay}
        sharedContext
      />,
    );
    fireEvent.click(container.querySelector(".cursor-pointer") as Element);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("keeps folder navigation in shared context even without canDownload", () => {
    const onOpenFolder = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "folder-9",
          isFolder: true,
          trackInfo: undefined,
          capabilities: { canDownload: false },
        })}
        onOpenFolder={onOpenFolder}
        sharedContext
      />,
    );
    fireEvent.click(container.querySelector(".cursor-pointer") as Element);
    expect(onOpenFolder).toHaveBeenCalledWith("folder-9", "My Song");
  });

  it("keeps non-shared play unchanged even when capabilities deny", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          capabilities: { canDownload: false },
        })}
        onPlay={onPlay}
      />,
    );
    fireEvent.click(container.querySelector(".cursor-pointer") as Element);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });
});

describe("SongCard signed-out root rows", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders a dimmed, non-openable row with the login subtitle", () => {
    const onOpenFolder = vi.fn();
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "root-google",
          title: "Cộng đồng Hi-Res",
          isFolder: true,
          sourceKind: "google",
          trackInfo: undefined,
          needsLogin: true,
        })}
        onOpenFolder={onOpenFolder}
        onPlay={onPlay}
      />,
    );

    const view = within(container);
    const card = view.getByRole("button", { name: /Cộng đồng Hi-Res/ });
    expect(card.getAttribute("aria-disabled")).toBe("true");
    expect(card.className).toContain("cursor-not-allowed");
    expect(card.className).toContain("opacity-50");
    expect(card.className).toContain("group");
    // Dimming/cursor differ, but the hover lift is the same as any song card.
    const inner = card.firstElementChild as HTMLElement;
    expect(inner.className).toContain("transition-all");
    expect(inner.className).toContain("duration-300");
    expect(inner.className).toContain("hover:shadow-md");
    expect(inner.className).toContain("group-hover:-translate-y-1");
    expect(inner.className).toContain("active:scale-[0.98]");
    expect(view.getByText("Cộng đồng Hi-Res")).not.toBeNull();
    expect(view.getByText("drive.needs_login")).not.toBeNull();
    expect(view.queryByText("drive.folders")).toBeNull();

    fireEvent.click(card);
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onOpenFolder).not.toHaveBeenCalled();
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("keeps normal folder rows openable and shows the folder label", () => {
    const onOpenFolder = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "root-google",
          title: "Root A",
          isFolder: true,
          sourceKind: "google",
          trackInfo: undefined,
        })}
        onOpenFolder={onOpenFolder}
      />,
    );

    const view = within(container);
    const card = view.getByRole("button", { name: /Root A/ });
    expect(card.getAttribute("aria-disabled")).toBeNull();
    expect(card.className).toContain("group");
    const inner = card.firstElementChild as HTMLElement;
    expect(inner.className).toContain("transition-all");
    expect(inner.className).toContain("duration-300");
    expect(inner.className).toContain("hover:shadow-md");
    expect(inner.className).toContain("group-hover:-translate-y-1");
    expect(inner.className).toContain("active:scale-[0.98]");
    expect(view.getByText("drive.folders")).not.toBeNull();
    fireEvent.click(card);
    expect(onOpenFolder).toHaveBeenCalledWith("root-google", "Root A");
  });
});

describe("SongCard Telegram playable tracks", () => {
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

  it("plays on click/Enter/Space, skips Drive metadata, and shows a row menu trigger", async () => {
    const onPlay = vi.fn();
    const item = makeItem({
      id: "-1001:5",
      title: "TG Song",
      sourceKind: "telegram",
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
      trackInfo: {
        id: "-1001:5",
        title: "TG Song",
        artist: "TG Artist",
        streamUrl: "",
        source: "telegram",
        size: 1234,
        durationSecs: 180,
        originalName: "tg.mp3",
        parentId: "telegram--1001",
        parentName: "Channel",
      },
    });
    const { container } = render(
      <SongCard {...baseProps} token="tok" item={item} onPlay={onPlay} />,
    );

    const card = container.querySelector(".cursor-pointer") as Element;
    fireEvent.click(card);
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onPlay).toHaveBeenCalledTimes(3);
    expect(onPlay).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "-1001:5",
        source: "telegram",
        title: "tg.mp3",
      }),
    );

    expect(screen.getByText("TG Artist")).not.toBeNull();
    expect(container.querySelector('[aria-haspopup="menu"]')).not.toBeNull();

    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
    });
    const telegramCalls = mockedFetch.mock.calls.filter(
      (call) => call[0] === "-1001:5",
    );
    expect(telegramCalls).toHaveLength(0);
  });
});
