// @vitest-environment jsdom
//
// PiP chrome parity (Slice 3/3): the transport row and the top-bar icons are
// the last two places where the PiP window still shipped its own look. These
// tests pin the behaviours the full-screen surfaces already guarantee — the
// spinner/retry ladder, the download gate, ONE merged time read-out, and the
// 1s auto-hide — because "parity" that is not asserted drifts back at the next
// edit.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { PipWindowView } from "./PipWindowView";
import { PIP_EVENTS, type PipStatePayload } from "../lib/pipWindow";
import type {
  PipChapter,
  PipSkipPrompt,
  PipSkipSegment,
} from "../lib/pipWindow/shared";
import en from "../locales/en/translation.json";

export interface CapturedListen {
  (event: { payload: unknown }): void;
}

/** Shape of the plain-object stand-in for `PhysicalSize` / `Monitor.size`. */
export interface FakeSize {
  width: number;
  height: number;
}

export interface FakeMonitor {
  name: string;
  position: { x: number; y: number };
  size: FakeSize;
  scaleFactor: number;
}

export interface FakeWindow {
  emitTo: (target: string, event: string, payload?: unknown) => Promise<void>;
  onCloseRequested: (
    handler: (event: { preventDefault: () => void }) => void,
  ) => Promise<() => void>;
  destroy: () => Promise<void>;
  /** PHYSICAL px, like the real binding. */
  innerSize: () => Promise<FakeSize>;
  scaleFactor: () => Promise<number>;
  setSize: (size: unknown) => Promise<void>;
  setMinSize: (size: unknown) => Promise<void>;
}

export const DEFAULT_MONITOR: FakeMonitor = {
  name: "test-monitor",
  position: { x: 0, y: 0 },
  size: { width: 2560, height: 1440 },
  scaleFactor: 2,
};

const mocks = vi.hoisted(() => ({
  listenHandlers: new Map<string, CapturedListen>(),
  /** Incremented by the `VideoSurface` stand-in: one tick per PiP render. */
  videoSurfaceRenders: 0,
  /** Props the `VideoSurface` stand-in was last rendered with. */
  videoSurfaceProps: [] as Array<Record<string, unknown>>,
  emitTo: vi.fn((...args: [string, string, unknown?]) => {
    void args;
    return Promise.resolve();
  }),
  emit: vi.fn(() => Promise.resolve()),
  onCloseRequested: vi.fn(() => Promise.resolve(() => undefined)),
  destroy: vi.fn(() => Promise.resolve()),
  invoke: vi.fn((...args: [string, unknown?]) => {
    void args;
    return Promise.resolve<unknown>(undefined);
  }),
  innerSize: vi.fn(() => Promise.resolve({ width: 480, height: 300 })),
  scaleFactor: vi.fn(() => Promise.resolve(1)),
  setSize: vi.fn((...args: [unknown]) => {
    void args;
    return Promise.resolve();
  }),
  setMinSize: vi.fn((...args: [unknown]) => {
    void args;
    return Promise.resolve();
  }),
  currentMonitor: vi.fn(() =>
    Promise.resolve({
      name: "test-monitor",
      position: { x: 0, y: 0 },
      size: { width: 2560, height: 1440 },
      scaleFactor: 2,
    }),
  ),
  getVideoAspect: vi.fn(() => Promise.resolve(16 / 9)),
  captureError: vi.fn((...args: [unknown]) => {
    void args;
    return Promise.resolve();
  }),
}));

// The view asks Rust to install the native browser-accelerator policy on this
// webview when it mounts. There is no bridge in jsdom, so it is mocked here and
// asserted below — that call IS the layer that stops WebView2's print dialog.
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, handler: CapturedListen) => {
    mocks.listenHandlers.set(event, handler);
    return Promise.resolve(() => undefined);
  }),
  emitTo: mocks.emitTo,
  emit: mocks.emit,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: (): FakeWindow => ({
    emitTo: mocks.emitTo,
    onCloseRequested: mocks.onCloseRequested,
    destroy: mocks.destroy,
    innerSize: mocks.innerSize,
    scaleFactor: mocks.scaleFactor,
    setSize: mocks.setSize,
    setMinSize: mocks.setMinSize,
  }),
  currentMonitor: mocks.currentMonitor,
}));

// Real-shaped far enough for assertions: the view hands a LogicalSize to
// `setSize`/`setMinSize`, and the tests read the numbers back off it.
vi.mock("@tauri-apps/api/dpi", () => ({
  LogicalSize: class LogicalSize {
    public width: number;
    public height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
  },
}));

// The real getter talks to mpv over IPC. Each test sets the ratio it wants; the
// module is mocked rather than the bridge because the fallback chain inside
// `getVideoAspect` is covered by the mpvControl tests, not here.
vi.mock("../lib/mpvControl/videoControls", () => ({
  getVideoAspect: mocks.getVideoAspect,
}));

// `captureError` writes to IndexedDB, which jsdom does not implement; mocking it
// also lets the aspect tests assert that a degraded path still reports itself.
vi.mock("../utils/errorLog", () => ({ captureError: mocks.captureError }));

// The real module only needs `WebviewWindow` at import time; the PiP view never
// constructs a window itself.
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: { getByLabel: () => null },
}));

// The video surface owns the native host rect sync and its own spinner. It is
// NOT under test here (and would flood the assertions with IPC noise), so it
// is replaced by an inert stand-in that keeps the exported event name.
//
// It doubles as a RENDER COUNTER for `PipWindowView`: an unmemoised function
// component is re-invoked on every parent render, so `videoSurfaceRenderCount`
// is exactly "how many times the PiP tree reconciled". That is what the
// `pip-state` churn tests below measure — React has no render hook, and this is
// cheaper and more honest than inventing one.
vi.mock("./NowPlaying/components/VideoSurface", () => ({
  VideoSurface: (props: Record<string, unknown>) => {
    mocks.videoSurfaceRenders += 1;
    mocks.videoSurfaceProps.push(props);
    return null;
  },
  VIDEO_HOST_OWNER_CHANGED_EVENT: "drplay:video-host-owner-changed",
}));

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

export const BASE_STATE: PipStatePayload = {
  title: "Video",
  isPlaying: false,
  currentTime: 0,
  duration: 120,
  volume: 0.5,
  isMuted: false,
  hasTrack: true,
  isVideo: true,
  isBuffering: false,
  hasError: false,
  hasEnded: false,
  buffered: [],
  isDownloading: false,
  trackId: "video-1",
  skipSegments: [],
  skipPrompt: null,
  chapters: [],
};

/** One segment on the wire, positioned in the middle of BASE_STATE's 120s. */
export const SEGMENT: PipSkipSegment = {
  id: "seg-1",
  start: 30,
  end: 60,
  category: "sponsor",
};

/** The manual-mode prompt the publisher offers at the playhead. */
export const PROMPT: PipSkipPrompt = {
  id: "seg-1",
  start: 30,
  end: 60,
  category: "sponsor",
  label: "Our sponsor",
};

/**
 * Drain the component's listener-registration chain. It is one async IIFE that
 * awaits five `listen()` calls in sequence (plus `onCloseRequested`), so a
 * bounded number of microtask turns settles it. `waitFor` is deliberately NOT
 * used: the chrome tests run on fake timers, where it would never advance.
 *
 * NOTE: `PIP_EVENTS.action` is a MAIN-window listener — the PiP view only
 * SENDS actions — so it is deliberately not part of this gate.
 */
export const PIP_LISTENED_EVENTS = [
  PIP_EVENTS.state,
  PIP_EVENTS.owner,
  PIP_EVENTS.release,
  PIP_EVENTS.requestReady,
  PIP_EVENTS.refreshSurface,
] as const;

export async function flushRegistration(maxTurns = 30): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn += 1) {
    const registered = PIP_LISTENED_EVENTS.every((event) =>
      mocks.listenHandlers.has(event),
    );
    // One extra turn so the final registration in the chain is committed.
    await act(async () => {
      await Promise.resolve();
    });
    if (registered) return;
  }
  throw new Error("pip listeners never registered");
}

export async function mountView(): Promise<ReturnType<typeof render>> {
  const view = render(<PipWindowView />);
  await flushRegistration();
  return view;
}

/** Drive the real `pip-state` listener, exactly as the IPC bridge would. */
export type StateOverride = Omit<
  Partial<PipStatePayload>,
  "trackId" | "skipSegments" | "skipPrompt" | "chapters"
> & {
  /** Explicit `undefined` is the "field absent" case older publishes have. */
  trackId?: string | null | undefined;
  skipSegments?: PipSkipSegment[] | undefined;
  skipPrompt?: PipSkipPrompt | null | undefined;
  chapters?: PipChapter[] | undefined;
};

export async function publish(overrides: StateOverride): Promise<void> {
  const handler = mocks.listenHandlers.get(PIP_EVENTS.state);
  if (handler === undefined) throw new Error("expected a pip-state listener");
  await act(async () => {
    handler({ payload: { ...BASE_STATE, ...overrides } });
    await Promise.resolve();
  });
}

/** The centre transport button (the only w-11 box in the row). */
export function transportButton(): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>("button.w-11");
  if (button === null) throw new Error("expected the transport button");
  return button;
}

/** Props handed to the mocked `VideoSurface` by the latest PiP render. */
export function lastVideoSurfaceProps(): Record<string, unknown> {
  const props = mocks.videoSurfaceProps[mocks.videoSurfaceProps.length - 1];
  if (props === undefined) throw new Error("expected a rendered VideoSurface");
  return props;
}

/** The view root, i.e. the element a pointer over the VIDEO targets. */
export function pipRoot(): HTMLElement {
  const root = document.querySelector<HTMLElement>("[role='presentation']");
  if (root === null) throw new Error("expected the PiP root");
  return root;
}

/** jsdom has no hit test; aim the hook's `elementFromPoint` at `element`. */
export function hitTestReturns(element: Element | null): void {
  Object.defineProperty(document, "elementFromPoint", {
    value: () => element,
    configurable: true,
    writable: true,
  });
}

export function hasIcon(root: HTMLElement, icon: string): boolean {
  return root.querySelector(`.lucide-${icon}`) !== null;
}

/** Let the aspect effect's await chain settle in a bounded number of turns. */
export async function settle(turns = 24): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** Every `pip_set_aspect_cmd` payload sent to Rust, in order. */
export function aspectInvocations(): unknown[] {
  return mocks.invoke.mock.calls
    .filter(([command]) => command === "pip_set_aspect_cmd")
    .map(([, args]) => args);
}

beforeEach(() => {
  mocks.videoSurfaceProps.length = 0;
  mocks.listenHandlers.clear();
  mocks.emitTo.mockClear();
  mocks.emit.mockClear();
  mocks.onCloseRequested.mockClear();
  mocks.destroy.mockClear();
  mocks.invoke.mockClear();
  mocks.innerSize.mockClear();
  mocks.scaleFactor.mockClear();
  mocks.setSize.mockClear();
  mocks.setMinSize.mockClear();
  mocks.currentMonitor.mockClear();
  mocks.getVideoAspect.mockClear();
  mocks.captureError.mockClear();
  mocks.innerSize.mockResolvedValue({ width: 480, height: 300 });
  mocks.scaleFactor.mockResolvedValue(1);
  mocks.setSize.mockResolvedValue(undefined);
  mocks.setMinSize.mockResolvedValue(undefined);
  mocks.currentMonitor.mockResolvedValue(DEFAULT_MONITOR);
  mocks.getVideoAspect.mockResolvedValue(16 / 9);
});

afterEach(() => {
  cleanup();
  // `hitTestReturns` installs an own property; jsdom has no native one to fall
  // back to, so deleting it restores the "no hit test available" state.
  Reflect.deleteProperty(document, "elementFromPoint");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

export const __hoisted = () => ({ mocks });
