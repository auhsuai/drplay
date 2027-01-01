// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EDITOR_HIDDEN_TRANSLATE_Y_PX,
  EDITOR_TAB_TRANSITION_MS,
} from "../layouts/editorTabTransition";
import { SkeletonTransition } from "./SkeletonTransition";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function createFakeRaf() {
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();
  const raf = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  const caf = vi.fn((id: number) => {
    queue.delete(id);
  });
  vi.stubGlobal("requestAnimationFrame", raf);
  vi.stubGlobal("cancelAnimationFrame", caf);
  return {
    raf,
    pending: () => queue.size,
    step(timestamp: number) {
      const batch = [...queue.entries()];
      queue.clear();
      for (const [, cb] of batch) cb(timestamp);
    },
  };
}

function stubMatchMedia(reduced: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function renderSwap(loading: boolean) {
  return (
    <SkeletonTransition
      loading={loading}
      skeleton={<div data-testid="sk">skeleton</div>}
    >
      <div data-testid="real">content</div>
    </SkeletonTransition>
  );
}

describe("SkeletonTransition (shared audio-editor fade/slide timing)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not show the skeleton when loading finishes inside the 300ms delay", () => {
    stubMatchMedia(false);
    const raf = createFakeRaf();
    const { container, rerender } = render(renderSwap(true));

    expect(screen.queryByTestId("sk")).toBeNull();
    expect(screen.queryByTestId("real")).toBeNull();
    advance(299);
    expect(screen.queryByTestId("sk")).toBeNull();

    rerender(renderSwap(false));
    const root = container.firstElementChild as HTMLElement;
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(screen.getByTestId("real")).toBeTruthy();
    expect(screen.queryByTestId("sk")).toBeNull();
    expect(raf.raf).not.toHaveBeenCalled();
  });

  it("shows the skeleton only after the 300ms delay while still loading", () => {
    stubMatchMedia(false);
    createFakeRaf();
    render(renderSwap(true));

    advance(299);
    expect(screen.queryByTestId("sk")).toBeNull();
    advance(1);
    expect(screen.getByTestId("sk")).toBeTruthy();
    expect(screen.queryByTestId("real")).toBeNull();
  });

  it("keeps the skeleton visible for at least 300ms when data arrives right after it appears", () => {
    stubMatchMedia(false);
    const raf = createFakeRaf();
    const { container, rerender } = render(renderSwap(true));
    const root = container.firstElementChild as HTMLElement;

    advance(300);
    expect(screen.getByTestId("sk")).toBeTruthy();
    advance(100);
    rerender(renderSwap(false));
    expect(root.dataset.transitionPhase).toBe("loading");
    expect(screen.getByTestId("sk")).toBeTruthy();
    expect(screen.queryByTestId("real")).toBeNull();

    // 199ms after data arrived is still inside the 300ms minimum visibility.
    advance(199);
    expect(root.dataset.transitionPhase).toBe("loading");
    expect(screen.getByTestId("sk")).toBeTruthy();

    advance(1);
    expect(root.dataset.transitionPhase).toBe("transitioning");
    expect(screen.getByTestId("sk")).toBeTruthy();
    expect(screen.getByTestId("real")).toBeTruthy();

    act(() => {
      raf.step(0);
      raf.step(EDITOR_TAB_TRANSITION_MS);
    });
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(screen.queryByTestId("sk")).toBeNull();
    expect(raf.pending()).toBe(0);
  });

  it("shows a slow-loading hint after 10s and an error + retry after 30s", () => {
    stubMatchMedia(false);
    createFakeRaf();
    const onRetry = vi.fn();
    render(
      <SkeletonTransition
        loading={true}
        skeleton={<div data-testid="sk">skeleton</div>}
        onRetry={onRetry}
        timeoutErrorMessage="Couldn't load this view"
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );

    advance(300);
    expect(screen.getByTestId("sk")).toBeTruthy();
    expect(screen.queryByTestId("skeleton-slow-loading")).toBeNull();

    // 10s from loading start: skeleton stays + small hint + retry.
    advance(9_700);
    expect(screen.getByTestId("sk")).toBeTruthy();
    expect(screen.getByTestId("skeleton-slow-loading").textContent).toContain(
      "common.slow_loading",
    );
    expect(screen.getByTestId("skeleton-retry")).toBeTruthy();

    // 30s from loading start: timeout becomes the error state with retry.
    advance(20_000);
    expect(screen.queryByTestId("sk")).toBeNull();
    expect(screen.queryByTestId("skeleton-slow-loading")).toBeNull();
    const error = screen.getByTestId("skeleton-timeout-error");
    expect(error.textContent).toContain("Couldn't load this view");
    fireEvent.click(screen.getByTestId("skeleton-retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("clears its timers when unmounted mid-load", () => {
    stubMatchMedia(false);
    createFakeRaf();
    const view = render(renderSwap(true));
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stays silent while refreshing when content data already exists", () => {
    stubMatchMedia(false);
    const raf = createFakeRaf();
    const { container, rerender } = render(
      <SkeletonTransition
        loading={true}
        hasData={true}
        skeleton={<div data-testid="sk">skeleton</div>}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );

    const root = container.firstElementChild as HTMLElement;
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(screen.getByTestId("real")).toBeTruthy();
    expect(screen.queryByTestId("sk")).toBeNull();

    advance(30_000);
    expect(screen.getByTestId("real")).toBeTruthy();
    expect(screen.queryByTestId("sk")).toBeNull();
    expect(screen.queryByTestId("skeleton-slow-loading")).toBeNull();
    expect(screen.queryByTestId("skeleton-timeout-error")).toBeNull();
    expect(raf.raf).not.toHaveBeenCalled();

    rerender(
      <SkeletonTransition
        loading={false}
        hasData={true}
        skeleton={<div data-testid="sk">skeleton</div>}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(screen.getByTestId("real")).toBeTruthy();
  });

  it("crossfades skeleton out and content in from one progress over the editor 300ms ease-in-out", () => {
    stubMatchMedia(false);
    const raf = createFakeRaf();
    const { container, rerender } = render(renderSwap(true));

    advance(300);
    expect(screen.getByTestId("sk")).toBeTruthy();
    expect(screen.queryByTestId("real")).toBeNull();
    const root = container.firstElementChild as HTMLElement;
    expect(root.dataset.transitionPhase).toBe("loading");

    // Let the minimum visibility window elapse so content arrival starts the
    // familiar fade/slide immediately.
    advance(300);

    rerender(renderSwap(false));

    // No blank frame: content is mounted in the same commit the skeleton starts
    // fading (both layers exist while phase = transitioning).
    expect(root.dataset.transitionPhase).toBe("transitioning");
    const content = screen.getByTestId("real").parentElement as HTMLElement;
    const skeleton = screen
      .getByTestId("sk")
      .closest('[data-transition-skeleton="true"]') as HTMLElement;
    expect(skeleton.className).toContain("absolute");
    expect(skeleton.className).toContain("pointer-events-none");
    expect(skeleton.getAttribute("aria-hidden")).toBe("true");
    expect(content.style.opacity).toBe("0");
    expect(content.style.transform).toBe(
      `translate3d(0, ${String(-EDITOR_HIDDEN_TRANSLATE_Y_PX)}px, 0)`,
    );
    expect(skeleton.style.opacity).toBe("1");
    expect(raf.pending()).toBe(1);

    act(() => {
      raf.step(0);
    });
    expect(content.style.opacity).toBe("0");
    act(() => {
      raf.step(150);
    });
    // ease-in-out midpoint = 0.5 → true crossfade (opacity sums to 1).
    const mid = Number(content.style.opacity);
    expect(mid).toBeCloseTo(0.5, 2);
    expect(Number(skeleton.style.opacity)).toBeCloseTo(1 - mid, 2);
    expect(parseFloat(content.style.transform.split(",")[1] ?? "")).toBeCloseTo(
      (mid - 1) * EDITOR_HIDDEN_TRANSLATE_Y_PX,
      1,
    );

    act(() => {
      raf.step(EDITOR_TAB_TRANSITION_MS);
    });
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(screen.queryByTestId("sk")).toBeNull();
    expect(screen.getByTestId("real")).toBeTruthy();
    expect(raf.pending()).toBe(0);
  });

  it("snaps instantly under prefers-reduced-motion without scheduling rAF", () => {
    stubMatchMedia(true);
    const raf = createFakeRaf();
    const { container, rerender } = render(renderSwap(true));
    advance(300);
    expect(screen.getByTestId("sk")).toBeTruthy();

    rerender(renderSwap(false));

    const root = container.firstElementChild as HTMLElement;
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(screen.queryByTestId("sk")).toBeNull();
    expect(screen.getByTestId("real")).toBeTruthy();
    expect(raf.raf).not.toHaveBeenCalled();
  });

  it("aborts a running fade cleanly when loading flips back true and restarts on next load", () => {
    stubMatchMedia(false);
    const raf = createFakeRaf();
    const { container, rerender } = render(renderSwap(true));
    advance(300);
    advance(300);
    rerender(renderSwap(false));
    act(() => {
      raf.step(0);
      raf.step(100);
    });
    expect(raf.pending()).toBe(1);

    rerender(renderSwap(true));

    const root = container.firstElementChild as HTMLElement;
    expect(root.dataset.transitionPhase).toBe("loading");
    expect(screen.queryByTestId("sk")).toBeNull();
    expect(screen.queryByTestId("real")).toBeNull();
    expect(raf.pending()).toBe(0);

    advance(300);
    expect(screen.getByTestId("sk")).toBeTruthy();

    advance(300);
    rerender(renderSwap(false));
    expect(root.dataset.transitionPhase).toBe("transitioning");
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(EDITOR_TAB_TRANSITION_MS);
    });
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(screen.queryByTestId("sk")).toBeNull();
  });

  it("initial render with loading=false shows only content (no transition)", () => {
    stubMatchMedia(false);
    const raf = createFakeRaf();
    const { container } = render(renderSwap(false));
    expect(
      (container.firstElementChild as HTMLElement).dataset.transitionPhase,
    ).toBe("ready");
    expect(screen.queryByTestId("sk")).toBeNull();
    expect(raf.raf).not.toHaveBeenCalled();
  });

  it("replays content fade/slide when contentKey changes with no loading state, without remounting children or showing a skeleton", () => {
    stubMatchMedia(false);
    const raf = createFakeRaf();
    const { container, rerender } = render(
      <SkeletonTransition
        loading={false}
        contentKey="sub"
        skeleton={<div data-testid="sk" />}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );
    const originalChild = screen.getByTestId("real");
    const root = container.firstElementChild as HTMLElement;

    rerender(
      <SkeletonTransition
        loading={false}
        contentKey="root"
        skeleton={<div data-testid="sk" />}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );

    expect(root.dataset.transitionPhase).toBe("entering");
    expect(screen.queryByTestId("sk")).toBeNull();
    expect(screen.getByTestId("real")).toBe(originalChild);
    const content = originalChild.parentElement as HTMLElement;
    expect(content.style.opacity).toBe("0");
    expect(content.style.transform).toBe(
      `translate3d(0, ${String(-EDITOR_HIDDEN_TRANSLATE_Y_PX)}px, 0)`,
    );
    act(() => {
      raf.step(0);
      raf.step(150);
    });
    expect(Number(content.style.opacity)).toBeCloseTo(0.5, 2);
    act(() => {
      raf.step(EDITOR_TAB_TRANSITION_MS);
    });
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(screen.getByTestId("real")).toBe(originalChild);

    // Same key rerender (e.g. data refresh) does not replay.
    rerender(
      <SkeletonTransition
        loading={false}
        contentKey="root"
        skeleton={<div data-testid="sk" />}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
  });

  it("a loading transition takes precedence over a simultaneous contentKey change, and rapid key changes restart cleanly", () => {
    stubMatchMedia(false);
    const raf = createFakeRaf();
    const { container, rerender } = render(
      <SkeletonTransition
        loading={true}
        contentKey="root"
        skeleton={<div data-testid="sk" />}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );
    const root = container.firstElementChild as HTMLElement;

    advance(300);
    advance(300);
    rerender(
      <SkeletonTransition
        loading={false}
        contentKey="sub"
        skeleton={<div data-testid="sk" />}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );
    expect(root.dataset.transitionPhase).toBe("transitioning");
    expect(screen.getByTestId("sk")).toBeTruthy();

    rerender(
      <SkeletonTransition
        loading={false}
        contentKey="sub-2"
        skeleton={<div data-testid="sk" />}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(screen.queryByTestId("sk")).toBeNull();

    rerender(
      <SkeletonTransition
        loading={false}
        contentKey="grandchild"
        skeleton={<div data-testid="sk" />}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );
    expect(root.dataset.transitionPhase).toBe("entering");
    act(() => {
      raf.step(0);
      raf.step(100);
    });
    rerender(
      <SkeletonTransition
        loading={false}
        contentKey="grandchild-2"
        skeleton={<div data-testid="sk" />}
      >
        <div data-testid="real">content</div>
      </SkeletonTransition>,
    );
    const content = screen.getByTestId("real").parentElement as HTMLElement;
    expect(content.style.opacity).toBe("0");
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(root.dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
  });
});
