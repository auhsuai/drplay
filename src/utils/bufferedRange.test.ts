// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { updateBufferBar } from "./bufferedRange";

function makeAudio(opts: {
  duration: number;
  currentTime: number;
  ranges: Array<[number, number]>;
}): HTMLMediaElement {
  const buffered: TimeRanges = {
    length: opts.ranges.length,
    start: (i: number) => opts.ranges[i]?.[0] ?? 0,
    end: (i: number) => opts.ranges[i]?.[1] ?? 0,
  };

  return {
    duration: opts.duration,
    currentTime: opts.currentTime,
    buffered,
  } as unknown as HTMLMediaElement;
}

describe("updateBufferBar", () => {
  const DUR = 1000;

  it("single contiguous range renders only ahead of the playhead (never behind it)", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: DUR,
      currentTime: 10,
      ranges: [[0, 30]],
    });
    updateBufferBar(container, audio);
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    // Buffer must only show ahead of the playhead: [10,30] of [0,30].
    expect(seg.style.left).toBe("1%");
    expect(seg.style.width).toBe("2%");
  });

  it("buffer segment keeps the original HEAD rounded-r-sm tail with a flat left seam head at the playhead", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: DUR,
      currentTime: 10,
      ranges: [[0, 30]],
    });
    updateBufferBar(container, audio);
    const seg = container.children[0] as HTMLElement;
    expect(seg.className).toContain("rounded-r-sm");
    expect(seg.className).not.toContain("rounded-l-sm");
    expect(seg.className).not.toContain("rounded-r-full");
    expect(seg.className).not.toContain("rounded-l-full");
    expect(seg.className).not.toContain("rounded-full");
  });

  it("buffer segments keep the original buffer tone (light bg-gray-400 / dark:bg-gray-500)", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: DUR,
      currentTime: 10,
      ranges: [[0, 30]],
    });
    updateBufferBar(container, audio);
    const tokens = (container.children[0] as HTMLElement).className.split(" ");
    expect(tokens).toContain("bg-gray-400");
    expect(tokens).toContain("dark:bg-gray-500");
    expect(tokens).not.toContain("bg-gray-500");
    expect(tokens).not.toContain("dark:bg-gray-300");
  });

  it("SPEC: buffered [0,60] at playhead 30/100 only shows 30→60 — no buffer starts before the playhead", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 100,
      currentTime: 30,
      ranges: [[0, 60]],
    });
    updateBufferBar(container, audio, 30);
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("30%");
    expect(seg.style.width).toBe("30%");
    expect(Number.parseFloat(seg.style.left)).toBeGreaterThanOrEqual(30);
  });

  it("SPEC: seeking back into buffered data recalculates buffer ahead of the new playhead (50→20, buffered [0,60])", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 100,
      currentTime: 50,
      ranges: [[0, 60]],
    });
    updateBufferBar(container, audio, 50);
    let seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("50%");
    expect(seg.style.width).toBe("10%");

    // Backward seek: the raw element still reports [0,60]. Buffer must now
    // start at the NEW playhead (20), hiding nothing behind it and showing no
    // part of the old pre-seek region.
    const back = makeAudio({
      duration: 100,
      currentTime: 20,
      ranges: [[0, 60]],
    });
    updateBufferBar(container, back, 20);
    expect(container.childElementCount).toBe(1);
    seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("20%");
    expect(seg.style.width).toBe("40%");
  });

  it("playheadSeconds overrides the raw clock for playhead math (range starting at the playhead starts there)", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 100,
      currentTime: 60, // raw clock ~200ms ahead of the throttled fill while playing
      ranges: [[50, 100]],
    });
    updateBufferBar(container, audio, 50);
    // The range starts exactly at the UI playhead (50), so it renders from 50.
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("50%");
    expect(seg.style.width).toBe("50%");
  });

  it("backward seek clips the already-played part instead of relying on the fill above", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 900,
      currentTime: 420,
      ranges: [[0, 900]],
    });
    updateBufferBar(container, audio);
    // The browser still reports the full [0,900] after a backward seek. Only
    // [420,900] is buffer ahead of the playhead; nothing is painted behind it.
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe(`${String((420 / 900) * 100)}%`);
    expect(seg.style.width).toBe(`${String(((900 - 420) / 900) * 100)}%`);
  });

  it("fully-past ranges are dropped; a crossing range is clipped at the playhead", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: DUR,
      currentTime: 60,
      ranges: [
        [0, 30],
        [50, 200],
      ],
    });
    updateBufferBar(container, audio);
    // [0,30] ends before currentTime -> dropped; [50,200] straddles the
    // playhead -> only [60,200] is ahead of the playhead.
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe(`${String((60 / DUR) * 100)}%`);
    expect(seg.style.width).toBe(`${String(((200 - 60) / DUR) * 100)}%`);
  });

  it("BUG regression: no visible segments remain when every buffered range is in the past", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: DUR,
      currentTime: 500,
      ranges: [
        [0, 100],
        [200, 300],
      ],
    });
    updateBufferBar(container, audio);
    expect(container.childElementCount).toBe(0);
  });

  it("forward seek with non-contiguous ranges clips the new segment at the playhead", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: DUR,
      currentTime: 505,
      ranges: [
        [0, 30],
        [500, 510],
      ],
    });
    updateBufferBar(container, audio);
    // The pre-seek [0,30] region is fully in the past now; [500,510] spans the
    // playhead -> only [505,510] is ahead of the playhead.
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe(`${String((505 / DUR) * 100)}%`);
    expect(seg.style.width).toBe(`${String(((510 - 505) / DUR) * 100)}%`);
  });

  it("SPEC: disconnected buffered range ahead of playhead is hidden; only the contiguous run at the playhead shows", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 100,
      currentTime: 20,
      ranges: [
        [0, 30],
        [60, 90],
      ],
    });
    updateBufferBar(container, audio, 20);
    // Only [20,30] (the run containing the playhead) is visible; the
    // disconnected [60,90] range must not render at all.
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("20%");
    expect(seg.style.width).toBe("10%");
  });

  it("SPEC: seeking away from a disconnected range hides it and recalculates immediately", () => {
    const container = document.createElement("div");
    const at70 = makeAudio({
      duration: 100,
      currentTime: 70,
      ranges: [
        [0, 30],
        [60, 90],
      ],
    });
    updateBufferBar(container, at70, 70);
    expect(container.childElementCount).toBe(1);
    let seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("70%");
    expect(seg.style.width).toBe("20%");

    // Seek back to 10: the old [60,90]/[70,90] segment disappears; only the
    // contiguous [10,30] run remains.
    const at10 = makeAudio({
      duration: 100,
      currentTime: 10,
      ranges: [
        [0, 30],
        [60, 90],
      ],
    });
    updateBufferBar(container, at10, 10);
    expect(container.childElementCount).toBe(1);
    seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("10%");
    expect(seg.style.width).toBe("20%");

    // Seek into the uncovered gap (40): no contiguous buffer at all → the
    // stale child is removed.
    const at40 = makeAudio({
      duration: 100,
      currentTime: 40,
      ranges: [
        [0, 30],
        [60, 90],
      ],
    });
    updateBufferBar(container, at40, 40);
    expect(container.childElementCount).toBe(0);
  });

  it("SPEC: contiguous ranges (end == next start) merge into one continuous run from playhead to the loaded end", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 100,
      currentTime: 20,
      ranges: [
        [0, 30],
        [30, 60],
      ],
    });
    updateBufferBar(container, audio, 20);
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("20%");
    expect(seg.style.width).toBe("40%");
  });

  it("overlapping/multiple ranges merge into a single continuous segment and stale children are removed", () => {
    const container = document.createElement("div");
    const two = makeAudio({
      duration: DUR,
      currentTime: 5,
      ranges: [
        [0, 30],
        [4, 200],
      ],
    });
    updateBufferBar(container, two);
    expect(container.childElementCount).toBe(1);
    const one = makeAudio({
      duration: DUR,
      currentTime: 60,
      ranges: [
        [0, 30],
        [50, 200],
      ],
    });
    updateBufferBar(container, one);
    expect(container.childElementCount).toBe(1);
  });

  it("reconciles in place: identical run geometry skips all DOM writes; moving playhead only updates style on the same child node", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 100,
      currentTime: 30,
      ranges: [
        [0, 60],
        [60, 90],
      ],
    });
    updateBufferBar(container, audio, 30);
    expect(container.childElementCount).toBe(1);
    const child = container.children[0] as HTMLElement;
    expect(child.style.left).toBe("30%");
    expect(child.style.width).toBe("60%");

    const observer = new MutationObserver(() => undefined);
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class"],
    });

    // Same contiguous run/geometry → no DOM mutations at all.
    updateBufferBar(container, audio, 30);
    expect(observer.takeRecords()).toHaveLength(0);

    // Playhead moves within the same run: only style changes on the SAME node
    // (no childList remove/recreate).
    const moved = makeAudio({
      duration: 100,
      currentTime: 35,
      ranges: [
        [0, 60],
        [60, 90],
      ],
    });
    updateBufferBar(container, moved, 35);
    const moveRecords = observer.takeRecords();
    expect(moveRecords.some((r) => r.type === "childList")).toBe(false);
    expect(container.children[0]).toBe(child);
    expect(child.style.left).toBe("35%");
    expect(Number.parseFloat(child.style.width)).toBeCloseTo(55, 6);

    // Seek into an uncovered gap: one childList removal, then repeats are
    // no-ops (no thrashing).
    const gap = makeAudio({
      duration: 100,
      currentTime: 70,
      ranges: [
        [0, 60],
        [90, 100],
      ],
    });
    updateBufferBar(container, gap, 70);
    expect(container.childElementCount).toBe(0);
    expect(observer.takeRecords().length).toBeGreaterThan(0);
    updateBufferBar(container, gap, 70);
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
  });

  it("empty buffered data clears the container", () => {
    const container = document.createElement("div");
    const two = makeAudio({
      duration: DUR,
      currentTime: 5,
      ranges: [
        [0, 30],
        [4, 200],
      ],
    });
    updateBufferBar(container, two);
    expect(container.childElementCount).toBe(1);
    const empty = makeAudio({ duration: DUR, currentTime: 0, ranges: [] });
    updateBufferBar(container, empty);
    expect(container.childElementCount).toBe(0);
  });

  it("invalid duration clears the container", () => {
    const container = document.createElement("div");
    const two = makeAudio({
      duration: DUR,
      currentTime: 5,
      ranges: [
        [0, 30],
        [4, 200],
      ],
    });
    updateBufferBar(container, two);
    const bad = makeAudio({
      duration: NaN,
      currentTime: 10,
      ranges: [[0, 30]],
    });
    updateBufferBar(container, bad);
    expect(container.childElementCount).toBe(0);
  });

  it("null container is a no-op", () => {
    const audio = makeAudio({
      duration: DUR,
      currentTime: 10,
      ranges: [[0, 30]],
    });
    expect(() => {
      updateBufferBar(null, audio);
    }).not.toThrow();
  });

  it("BUG regression (round 2): stale pre-seek range fully ahead of the playhead is dropped", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 900,
      currentTime: 420,
      ranges: [[720, 750]],
    });
    updateBufferBar(container, audio);
    // [12:00,12:30] was buffered before seeking back to 7:00; it sits entirely
    // ahead of the playhead, so rendering it would show a phantom segment at
    // the old position instead of the buffer at the new one.
    expect(container.childElementCount).toBe(0);
  });

  it("SPEC: range [10,100] at UI playhead 50 only paints [50,100] — no left part before the playhead", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 100,
      currentTime: 60, // raw clock ~200ms ahead of the throttled fill while playing
      ranges: [[10, 100]],
    });
    updateBufferBar(container, audio, 50);
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("50%");
    expect(seg.style.width).toBe("50%");
  });

  it("range starting exactly at the playhead renders one segment starting at that playhead", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 900,
      currentTime: 420,
      ranges: [[420, 450]],
    });
    updateBufferBar(container, audio);
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe(`${String((420 / 900) * 100)}%`);
    expect(seg.style.width).toBe(`${String((30 / 900) * 100)}%`);
  });

  it("contiguous range spanning the playhead paints only its ahead-of-playhead part", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 900,
      currentTime: 420,
      ranges: [[0, 900]],
    });
    updateBufferBar(container, audio);
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe(`${String((420 / 900) * 100)}%`);
    expect(seg.style.width).toBe(`${String((480 / 900) * 100)}%`);
  });

  it("BUFFER LENGTH: a short ahead range renders exactly its proportional width with no min-width/pad/stretch", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 100,
      currentTime: 20,
      ranges: [[20, 23]],
    });
    updateBufferBar(container, audio, 20);
    expect(container.childElementCount).toBe(1);
    const seg = container.children[0] as HTMLElement;
    expect(seg.style.left).toBe("20%");
    expect(seg.style.width).toBe("3%");
    expect(seg.style.minWidth).toBe("");
    expect(seg.className).not.toContain("rounded-l-sm");
    expect(seg.className).toContain("rounded-r-sm");
  });

  it("BUFFER ABSENT: empty ranges or a non-finite playhead renders no buffer UI", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 100,
      currentTime: 20,
      ranges: [[20, 40]],
    });
    updateBufferBar(container, audio, 20);
    expect(container.childElementCount).toBe(1);

    const empty = makeAudio({ duration: 100, currentTime: 20, ranges: [] });
    updateBufferBar(container, empty, 20);
    expect(container.childElementCount).toBe(0);

    updateBufferBar(container, audio, 20);
    expect(container.childElementCount).toBe(1);
    const nan = makeAudio({
      duration: 100,
      currentTime: Number.NaN,
      ranges: [[0, 90]],
    });
    updateBufferBar(container, nan, Number.NaN);
    expect(container.childElementCount).toBe(0);
  });

  it("BUFFER DISCONNECTED: a short range not containing the playhead renders nothing", () => {
    const container = document.createElement("div");
    const audio = makeAudio({
      duration: 1000,
      currentTime: 500,
      ranges: [[100, 103]],
    });
    updateBufferBar(container, audio, 500);
    expect(container.childElementCount).toBe(0);
  });
});
