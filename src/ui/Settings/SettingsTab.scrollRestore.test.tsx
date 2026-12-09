// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";
import { render, cleanup, waitFor, act } from "@testing-library/react";
import type { ThemeType } from "../../hooks/useTheme";
import { SettingsTab } from "./SettingsTab";
import {
  VIEW_SCROLL_IDS,
  viewScrollScope,
  useDriveStore,
} from "../../store/driveStore";
import { useAuthStore } from "../../store/authStore";
import { getCurrentUserEmail } from "../../utils/storageKeys";

// Regression: Settings lost its scroll position on every tab switch.
// TabContentRouter unmounts the tab (only HomeTab is kept alive), so the
// `<main>` scroller is recreated at scrollTop 0. Settings has NO virtualizer:
// the plain scrollTop is enough, captured from a throttled scroll listener and
// restored in a layout effect (before paint, so there is no visible jump).

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

vi.mock("../../utils/cache", () => ({
  clearAppCache: vi.fn(),
  getCacheSizes: vi.fn(),
  getFallbackEngineSize: vi.fn().mockResolvedValue(null),
  removeFallbackEngine: vi.fn(),
  FALLBACK_ENGINE_ID: "fallback_engine",
  CACHE_CATEGORY_LABELS: {
    metadata: "Song information cache",
    files: "File list cache",
    covers: "Covers and thumbnails",
    prefetch: "Preloaded data",
  },
}));

vi.mock("../../utils/downloadPath", () => ({
  getEffectiveDownloadPath: vi.fn().mockResolvedValue(""),
  setCustomDownloadPath: vi.fn(),
}));

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));

// Child sections pull IndexedDB/i18n/Drive edges that are irrelevant here.
vi.mock("./components/LanguageDropdown", () => ({
  LanguageDropdown: () => null,
}));
vi.mock("./components/ThemeDropdown", () => ({ ThemeDropdown: () => null }));
vi.mock("./components/CreditsSection", () => ({ CreditsSection: () => null }));
vi.mock("./components/ErrorLogSection", () => ({
  ErrorLogSection: () => null,
}));
vi.mock("./components/FallbackEngineSection", () => ({
  FallbackEngineSection: () => null,
}));
vi.mock("./components/ShortcutsSection", () => ({
  ShortcutsSection: () => null,
}));
vi.mock("./components/SkipSegmentsSection", () => ({
  SkipSegmentsSection: () => null,
}));
vi.mock("./components/CacheManagerModal", () => ({
  CacheManagerModal: () => null,
}));

const baseProps = {
  theme: "dark" as ThemeType,
  setTheme: vi.fn(),
  minimizeToTray: false,
  setMinimizeToTray: vi.fn(),
  setShowFolderSelection: vi.fn(),
  setShowTrashScreen: vi.fn(),
  configSync: null,
  onRetryConfigSync: vi.fn<() => Promise<void>>(),
};

function settingsScope(account = getCurrentUserEmail()): string {
  return viewScrollScope(VIEW_SCROLL_IDS.settings, account);
}

function settingsMain(): HTMLElement {
  const main = document.querySelector("main");
  if (main === null) throw new Error("SettingsTab <main> not rendered");
  return main;
}

// The restored scrollTop is the value the component wrote to the container.
function restoredOffset(): number {
  return settingsMain().scrollTop;
}

describe("SettingsTab scroll restore (tab-switch regression)", () => {
  beforeEach(() => {
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
  });

  it("captures the scrollTop on unmount and restores it on the next mount", () => {
    const first = render(<SettingsTab {...baseProps} />);
    const main = settingsMain();
    main.scrollTop = 640;
    act(() => {
      main.dispatchEvent(new Event("scroll"));
    });
    first.unmount();

    // Flushed synchronously by the unmount cleanup — no debounce wait needed.
    expect(useDriveStore.getState().viewScroll[settingsScope()]?.offset).toBe(
      640,
    );

    render(<SettingsTab {...baseProps} />);
    expect(restoredOffset()).toBe(640);
  });

  it("restores before paint (layout effect), so the tab does not flash at the top", () => {
    const scope = settingsScope();
    useDriveStore.setState({
      viewScroll: { [scope]: { scope, offset: 900, snapshot: [] } },
    });

    render(<SettingsTab {...baseProps} />);

    // By the time render() returns to the test, the layout effect has run.
    expect(restoredOffset()).toBe(900);
  });

  it("never restores a position captured for a DIFFERENT account", () => {
    const foreign = settingsScope("previous@example.com");
    useDriveStore.setState({
      viewScroll: { [foreign]: { scope: foreign, offset: 900, snapshot: [] } },
    });

    render(<SettingsTab {...baseProps} />);

    expect(restoredOffset()).toBe(0);
  });

  it("coalesces scroll events into one store write instead of one per event", async () => {
    const writes: number[] = [];
    const unsubscribe = useDriveStore.subscribe((state) => {
      const record = state.viewScroll[settingsScope()];
      if (record !== undefined) writes.push(record.offset);
    });

    render(<SettingsTab {...baseProps} />);
    const main = settingsMain();
    // Five scroll events inside one debounce window.
    for (let step = 1; step <= 5; step += 1) {
      main.scrollTop = step * 100;
      act(() => {
        main.dispatchEvent(new Event("scroll"));
      });
    }
    expect(writes).toHaveLength(0);

    await waitFor(() => {
      expect(useDriveStore.getState().viewScroll[settingsScope()]?.offset).toBe(
        500,
      );
    });
    expect(writes).toHaveLength(1);
    unsubscribe();
  });

  it("does not re-render on scroll (the position never enters React state)", async () => {
    let renders = 0;
    const Probe = () => {
      renders += 1;
      return null;
    };

    const view = render(
      <>
        <SettingsTab {...baseProps} />
        <Probe />
      </>,
    );
    // Settle the tab's own async work (download-path load) before taking the
    // baseline, so its one-off commit cannot be mistaken for a scroll-driven
    // render.
    await act(async () => {
      await Promise.resolve();
    });
    const afterMount = renders;
    const main = settingsMain();

    for (let step = 1; step <= 5; step += 1) {
      main.scrollTop = step * 120;
      act(() => {
        main.dispatchEvent(new Event("scroll"));
      });
    }

    // A render here would mean the scroll position was mirrored into state.
    expect(renders).toBe(afterMount);
    view.unmount();
  });

  it("starts at the top when nothing was recorded", () => {
    render(<SettingsTab {...baseProps} />);
    expect(restoredOffset()).toBe(0);
  });

  it("restores again after the scroller grows (sections render after the layout effect)", () => {
    // The documented limit of a plain-scroller restore: at layout-effect time
    // the browser clamps scrollTop to the height rendered so far. Sections that
    // mount later (async children, expanded logs) grow the container, so the
    // restore is re-applied on the next layout pass while the user has not
    // touched the scroller.
    const scope = settingsScope();
    useDriveStore.setState({
      viewScroll: { [scope]: { scope, offset: 900, snapshot: [] } },
    });

    const view = render(<SettingsTab {...baseProps} />);
    const main = settingsMain();
    // Simulate "content was too short at mount": the browser clamped it.
    main.scrollTop = 0;
    expect(main.scrollTop).toBe(0);

    // Growth is observed through a ResizeObserver-free path: a re-render of the
    // tab (any parent state change) re-runs the restore while untouched.
    view.rerender(<SettingsTab {...baseProps} theme="light" />);

    expect(main.scrollTop).toBe(900);
  });

  it("stops re-applying once the user scrolls — the restore never fights them", async () => {
    const scope = settingsScope();
    useDriveStore.setState({
      viewScroll: { [scope]: { scope, offset: 900, snapshot: [] } },
    });

    const view = render(<SettingsTab {...baseProps} />);
    const main = settingsMain();
    expect(main.scrollTop).toBe(900);

    // The user scrolls somewhere else. The debounced write records it and the
    // re-apply is disabled for good.
    act(() => {
      main.scrollTop = 300;
      main.dispatchEvent(new Event("scroll"));
    });
    await waitFor(() => {
      expect(useDriveStore.getState().viewScroll[scope]?.offset).toBe(300);
    });

    // A later commit (content growth, theme flip, any parent state) must NOT
    // yank the viewport back to the old position.
    view.rerender(<SettingsTab {...baseProps} theme="light" />);
    expect(main.scrollTop).toBe(300);
  });

  it("survives React StrictMode's double mount (dev builds) without losing the record", () => {
    // StrictMode mounts, tears down and re-mounts every effect in dev. The
    // capture cleanup runs in that teardown, so it must write the position the
    // user actually has — not wipe a valid record before the restore reads it.
    const scope = settingsScope();
    useDriveStore.setState({
      viewScroll: { [scope]: { scope, offset: 900, snapshot: [] } },
    });

    const view = render(
      <StrictMode>
        <SettingsTab {...baseProps} />
      </StrictMode>,
    );

    expect(restoredOffset()).toBe(900);

    // Scrolling inside the double-mounted tree still records the real value.
    act(() => {
      const main = settingsMain();
      main.scrollTop = 900;
      main.dispatchEvent(new Event("scroll"));
    });
    view.unmount();
    expect(useDriveStore.getState().viewScroll[scope]?.offset).toBe(900);
  });
});
