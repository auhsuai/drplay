// @vitest-environment jsdom
// measureDropRegion: the box the dashed drop outline may draw.
//
// The region itself is as tall as the whole listing, so its raw rect is the
// whole listing's rect (top negative once the user scrolls). The overlay must
// instead hug the part of the list that is ON SCREEN, i.e. the rect clipped to
// the scrollport it lives in - a clipped box does not move when the content
// scrolls under it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DROP_REGION_SELECTOR, measureDropRegion } from "./uploadDropRegion";

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

/** jsdom reports every rect as zeros; each test states the numbers it asserts. */
function makeRect({ top, left, width, height }: Box): DOMRect {
  const right = left + width;
  const bottom = top + height;
  return {
    top,
    left,
    width,
    height,
    right,
    bottom,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function stubRect(element: Element, box: Box): void {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(makeRect(box));
}

function makeElement(style?: Record<string, string>): HTMLDivElement {
  const element = document.createElement("div");
  if (style) Object.assign(element.style, style);
  return element;
}

/** A scroll container the region can live in (the `MainContent` <main>). */
function mountScrollport(box: Box): HTMLDivElement {
  const scrollport = makeElement({ overflowY: "auto" });
  stubRect(scrollport, box);
  document.body.appendChild(scrollport);
  return scrollport;
}

function mountRegion(parent: HTMLElement, box: Box): HTMLDivElement {
  const region = makeElement();
  region.setAttribute("data-drop-region", "");
  stubRect(region, box);
  parent.appendChild(region);
  return region;
}

describe("measureDropRegion", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("clips a region taller than its scrollport to the visible part", () => {
    const scrollport = mountScrollport({
      top: 0,
      left: 0,
      width: 1000,
      height: 600,
    });
    mountRegion(scrollport, { top: 0, left: 20, width: 960, height: 3000 });

    expect(measureDropRegion()).toEqual({
      top: 0,
      left: 20,
      width: 960,
      height: 600,
    });
  });

  it("returns the same box before and after the list scrolls (no drift)", () => {
    const scrollport = mountScrollport({
      top: 0,
      left: 0,
      width: 1000,
      height: 600,
    });
    const region = mountRegion(scrollport, {
      top: 0,
      left: 20,
      width: 960,
      height: 3000,
    });
    const atTop = measureDropRegion();

    // 1200px of content have scrolled past the top edge already.
    stubRect(region, { top: -1200, left: 20, width: 960, height: 3000 });
    const scrolled = measureDropRegion();

    expect(scrolled).toEqual(atTop);
  });

  it("leaves the sticky view header uncovered", () => {
    const scrollport = mountScrollport({
      top: 0,
      left: 0,
      width: 1000,
      height: 600,
    });
    const header = makeElement();
    header.setAttribute("data-view-header", "");
    stubRect(header, { top: 0, left: 0, width: 1000, height: 120 });
    scrollport.appendChild(header);
    mountRegion(scrollport, { top: 0, left: 20, width: 960, height: 3000 });

    expect(measureDropRegion()).toEqual({
      top: 120,
      left: 20,
      width: 960,
      height: 480,
    });
  });

  it("ignores a header that lives in another scroll container", () => {
    const header = makeElement();
    header.setAttribute("data-view-header", "");
    stubRect(header, { top: 0, left: 0, width: 1000, height: 120 });
    document.body.appendChild(header);
    const scrollport = mountScrollport({
      top: 120,
      left: 0,
      width: 1000,
      height: 600,
    });
    mountRegion(scrollport, { top: 120, left: 20, width: 960, height: 3000 });

    expect(measureDropRegion()?.top).toBe(120);
  });

  it("draws nothing once the whole region is scrolled out of view", () => {
    const scrollport = mountScrollport({
      top: 0,
      left: 0,
      width: 1000,
      height: 600,
    });
    mountRegion(scrollport, { top: -3000, left: 20, width: 960, height: 3000 });

    expect(measureDropRegion()).toBeNull();
  });

  it("draws nothing when the view has no drop region", () => {
    expect(document.querySelector(DROP_REGION_SELECTOR)).toBeNull();
    expect(measureDropRegion()).toBeNull();
  });

  it("falls back to the window when no ancestor scrolls", () => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(600);
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(500);
    mountRegion(document.body, { top: 100, left: 0, width: 800, height: 900 });

    expect(measureDropRegion()).toEqual({
      top: 100,
      left: 0,
      width: 500,
      height: 500,
    });
  });
});
