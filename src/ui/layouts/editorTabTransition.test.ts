// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EDITOR_HIDDEN_TRANSLATE_Y_PX,
  EDITOR_TAB_TRANSITION_EASING,
  EDITOR_TAB_TRANSITION_MS,
  PLAYERBAR_HEIGHT_PX,
  createEditorTabTransitionController,
  easeInOutEditorTab,
} from "./editorTabTransition";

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
    caf,
    pending: () => queue.size,
    step(timestamp: number) {
      const batch = [...queue.entries()];
      queue.clear();
      for (const [, cb] of batch) cb(timestamp);
    },
  };
}

function stubMatchMedia(reduced: boolean) {
  const matchMedia = vi.fn((query: string) => ({
    matches: reduced && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  vi.stubGlobal("matchMedia", matchMedia);
  return matchMedia;
}

function numberFrom(styleValue: string, pattern: RegExp): number {
  const match = pattern.exec(styleValue);
  if (!match)
    throw new Error(`no match for ${String(pattern)} in ${styleValue}`);
  return Number(match[1]);
}

function advanceTo(
  fake: ReturnType<typeof createFakeRaf>,
  timestamps: number[],
) {
  for (const ts of timestamps) {
    if (fake.pending() > 0) fake.step(ts);
  }
}

describe("editor tab transition controller", () => {
  beforeEach(() => {
    stubMatchMedia(false);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exposes shared 300ms ease-in-out constants and a symmetric cubic-bezier curve", () => {
    expect(EDITOR_TAB_TRANSITION_MS).toBe(300);
    expect(EDITOR_TAB_TRANSITION_EASING).toBe("cubic-bezier(0.42, 0, 0.58, 1)");
    expect(PLAYERBAR_HEIGHT_PX).toBe(98);
    expect(EDITOR_HIDDEN_TRANSLATE_Y_PX).toBeLessThanOrEqual(12);
    expect(easeInOutEditorTab(0)).toBe(0);
    expect(easeInOutEditorTab(1)).toBe(1);
    expect(easeInOutEditorTab(0.5)).toBeCloseTo(0.5, 5);
    let previous = 0;
    for (let i = 1; i <= 10; i++) {
      const current = easeInOutEditorTab(i / 10);
      expect(current).toBeGreaterThanOrEqual(previous);
      previous = current;
    }
  });

  it("drives editor opacity/transform, slot height and slide transform from one p per frame", () => {
    const raf = createFakeRaf();
    const controller = createEditorTabTransitionController(false);
    const slot = document.createElement("div");
    const slide = document.createElement("div");
    const editor = document.createElement("div");
    controller.setPlayerbarSlot(slot);
    controller.setPlayerbarSlide(slide);
    controller.setEditorElement(editor);

    expect(slot.style.height).toBe("98px");
    expect(slide.style.transform).toBe("translateY(0%)");
    expect(editor.style.opacity).toBe("0");
    expect(editor.style.transform).toBe("translate3d(0, -12px, 0)");
    expect(editor.style.visibility).toBe("hidden");
    expect(editor.style.pointerEvents).toBe("none");

    controller.setTarget(true);
    expect(raf.pending()).toBe(1);

    const samples: Array<{
      p: number;
      height: number;
      slide: number;
      y: number;
    }> = [];
    for (const ts of [0, 50, 100, 150, 200, 250, 300]) {
      raf.step(ts);
      const p = Number(editor.style.opacity);
      const height = parseFloat(slot.style.height);
      const slideY = numberFrom(slide.style.transform, /translateY\((.+)%\)/);
      const editorY = numberFrom(
        editor.style.transform,
        /translate3d\(0, (.+)px, 0\)/,
      );
      samples.push({ p, height, slide: slideY, y: editorY });
      expect(height).toBeCloseTo(PLAYERBAR_HEIGHT_PX * (1 - p), 1);
      expect(slideY).toBeCloseTo(100 * p, 1);
      expect(editorY).toBeCloseTo((p - 1) * EDITOR_HIDDEN_TRANSLATE_Y_PX, 1);
      expect(editor.style.visibility).toBe("visible");
      expect(editor.style.pointerEvents).toBe(p > 0 ? "auto" : "none");
    }
    expect(samples[0]?.p).toBe(0);
    expect(samples[6]?.p).toBe(1);
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i]?.p ?? 0).toBeGreaterThanOrEqual(samples[i - 1]?.p ?? 0);
      expect(samples[i]?.height ?? 0).toBeLessThanOrEqual(
        samples[i - 1]?.height ?? 0,
      );
    }
    expect(Number(editor.style.opacity)).toBe(1);
    expect(slot.style.height).toBe("0px");
    expect(slide.style.transform).toBe("translateY(100%)");
    expect(editor.style.transform).toBe("translate3d(0, 0px, 0)");
    expect(raf.pending()).toBe(0);
    expect(raf.raf).toHaveBeenCalledTimes(7);
  });

  it("reverses mid-flight from the current progress without jumping", () => {
    const raf = createFakeRaf();
    const controller = createEditorTabTransitionController(false);
    const slot = document.createElement("div");
    const slide = document.createElement("div");
    const editor = document.createElement("div");
    controller.setPlayerbarSlot(slot);
    controller.setPlayerbarSlide(slide);
    controller.setEditorElement(editor);

    controller.setTarget(true);
    raf.step(0);
    raf.step(100);
    const before = Number(editor.style.opacity);
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(1);

    controller.setTarget(false);
    // Next frame still begins from the same p (no jump to 1 or 0).
    raf.step(100);
    expect(Number(editor.style.opacity)).toBeCloseTo(before, 5);
    raf.step(250);
    const mid = Number(editor.style.opacity);
    expect(mid).toBeLessThan(before);
    expect(mid).toBeGreaterThan(0);
    expect(parseFloat(slot.style.height)).toBeCloseTo(
      PLAYERBAR_HEIGHT_PX * (1 - mid),
      1,
    );
    raf.step(400);
    expect(controller.getProgress()).toBe(0);
    expect(slot.style.height).toBe("98px");
    expect(slide.style.transform).toBe("translateY(0%)");
    expect(editor.style.opacity).toBe("0");
    expect(editor.style.visibility).toBe("hidden");
    expect(raf.pending()).toBe(0);
  });

  it("settles to the final target after rapid toggling and stops the rAF loop", () => {
    const raf = createFakeRaf();
    const controller = createEditorTabTransitionController(false);
    const slot = document.createElement("div");
    const slide = document.createElement("div");
    const editor = document.createElement("div");
    controller.setPlayerbarSlot(slot);
    controller.setPlayerbarSlide(slide);
    controller.setEditorElement(editor);

    controller.setTarget(true);
    raf.step(0);
    raf.step(60);
    controller.setTarget(false);
    raf.step(60);
    controller.setTarget(true);
    controller.setTarget(false);
    controller.setTarget(true);
    controller.setTarget(false);
    expect(raf.pending()).toBe(1);
    advanceTo(
      raf,
      Array.from({ length: 12 }, (_, i) => 60 + (i + 1) * 40),
    );
    expect(controller.getProgress()).toBe(0);
    expect(controller.getTarget()).toBe(0);
    expect(slot.style.height).toBe("98px");
    expect(slide.style.transform).toBe("translateY(0%)");
    expect(editor.style.opacity).toBe("0");
    expect(editor.style.visibility).toBe("hidden");
    expect(raf.pending()).toBe(0);
  });

  it("snaps to the target immediately under prefers-reduced-motion without scheduling rAF", () => {
    stubMatchMedia(true);
    const raf = createFakeRaf();
    const controller = createEditorTabTransitionController(false);
    const slot = document.createElement("div");
    const slide = document.createElement("div");
    const editor = document.createElement("div");
    controller.setPlayerbarSlot(slot);
    controller.setPlayerbarSlide(slide);
    controller.setEditorElement(editor);

    controller.setTarget(true);
    expect(raf.raf).not.toHaveBeenCalled();
    expect(controller.getProgress()).toBe(1);
    expect(slot.style.height).toBe("0px");
    expect(slide.style.transform).toBe("translateY(100%)");
    expect(editor.style.opacity).toBe("1");
    expect(editor.style.transform).toBe("translate3d(0, 0px, 0)");
    expect(editor.style.visibility).toBe("visible");

    controller.setTarget(false);
    expect(raf.raf).not.toHaveBeenCalled();
    expect(controller.getProgress()).toBe(0);
    expect(slot.style.height).toBe("98px");
    expect(slide.style.transform).toBe("translateY(0%)");
    expect(editor.style.opacity).toBe("0");
    expect(editor.style.visibility).toBe("hidden");
  });
});
