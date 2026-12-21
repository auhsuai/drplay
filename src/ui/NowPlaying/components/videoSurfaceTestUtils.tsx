// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
import { VIDEO_HOST_COMMANDS } from "../../../lib/videoHost";

// --- jsdom gaps this surface depends on, stubbed once -----------------------
// jsdom 29 has no ResizeObserver and no matchMedia (the same two gaps
// useResponsiveItems.ts already works around).
export type ChangeListener = () => void;
let resizeObserverObserveCount = 0;
let fireResizeObserver: () => void = () => {};
export class StubResizeObserver {
  constructor(cb: () => void) {
    fireResizeObserver = () => {
      cb();
    };
  }
  observe(): void {
    resizeObserverObserveCount += 1;
  }
  unobserve(): void {}
  disconnect(): void {}
}
export const mediaQueries: Array<{
  media: string;
  listeners: Set<ChangeListener>;
  dispatch: () => void;
}> = [];

export function setDevicePixelRatio(value: number): void {
  Object.defineProperty(window, "devicePixelRatio", {
    value,
    configurable: true,
  });
}

let cssRect = { left: 0, top: 0, width: 0, height: 0 };

export function rectCalls(): Array<Record<string, unknown>> {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === VIDEO_HOST_COMMANDS.setRect)
    .map((call) => call[1]);
}

export function visibleCalls(): boolean[] {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === VIDEO_HOST_COMMANDS.setVisible)
    .map((call) => call[1]["visible"] as boolean);
}

/** Let the component's rAF-coalesced measurement run. */
export async function flushFrame(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => {
        resolve();
      });
    });
  });
}

/** jsdom does not implement CSS transitions (or always TransitionEvent), so
 *  the component's transition listeners are driven with synthetic events. */
export function transitionEvent(type: string, propertyName: string): Event {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, "propertyName", { value: propertyName });
  return event;
}

beforeEach(() => {
  tauriMocks.invoke.mockReset();
  tauriMocks.invoke.mockResolvedValue(undefined);
  resizeObserverObserveCount = 0;
  fireResizeObserver = () => {};
  mediaQueries.length = 0;
  cssRect = { left: 100, top: 250, width: 800, height: 450 };
  setDevicePixelRatio(1.5);
  vi.stubGlobal("ResizeObserver", StubResizeObserver);
  (window as unknown as { matchMedia: unknown }).matchMedia = (
    media: string,
  ) => {
    const entry = {
      media,
      listeners: new Set<ChangeListener>(),
      dispatch: () => {
        for (const listener of [...entry.listeners]) listener();
      },
    };
    mediaQueries.push(entry);
    return {
      media,
      matches: false,
      addEventListener: (_type: string, listener: ChangeListener) => {
        entry.listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: ChangeListener) => {
        entry.listeners.delete(listener);
      },
    };
  };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => cssRect as DOMRect,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "matchMedia");
});

export const __hoisted = () => ({ tauriMocks });

export const __state = {
  get resizeObserverObserveCount() { return resizeObserverObserveCount; },
  set resizeObserverObserveCount(v: typeof resizeObserverObserveCount) { resizeObserverObserveCount = v; },
  get fireResizeObserver() { return fireResizeObserver; },
  set fireResizeObserver(v: typeof fireResizeObserver) { fireResizeObserver = v; },
  get cssRect() { return cssRect; },
  set cssRect(v: typeof cssRect) { cssRect = v; },
};
