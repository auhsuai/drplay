import { act, fireEvent, screen } from "@testing-library/react";

export interface ClipState {
  id: string;
  name: string;
  sourceName: string;
  sourceId?: string;
  trackId: string;
  startFrame: string;
  durationFrames: string;
  offsetFrames: string;
  stretch?: number;
  pitchSemitones?: number;
}

export interface EdlState {
  sampleRate: number;
  selectedTrackId: string | null;
  selectedClipIds: string[];
  tracks: Array<{ id: string; name: string }>;
  clips: ClipState[];
  selection: {
    startFrame: string;
    endFrame: string;
    trackIds: string[];
  } | null;
}

export function readState(): EdlState {
  const raw = screen.getByTestId("editor-edl-state").textContent ?? "{}";
  return JSON.parse(raw) as EdlState;
}

export function dispatchKey(key: string, mods: Partial<KeyboardEventInit> = {}): void {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...mods }),
    );
  });
}

export function installLanes(): HTMLElement {
  const lanes = screen.getByTestId("editor-lanes");
  lanes.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: 1200,
    height: 320,
    right: 1200,
    bottom: 320,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return lanes;
}

export function pointerDown(
  lanes: HTMLElement,
  x: number,
  y: number,
  mods: Record<string, unknown> = {},
): void {
  fireEvent.pointerDown(lanes, {
    button: 0,
    pointerId: 1,
    clientX: x,
    clientY: y,
    ...mods,
  });
}

export function pointerUp(lanes: HTMLElement, x: number, y: number): void {
  fireEvent.pointerUp(lanes, { pointerId: 1, clientX: x, clientY: y });
}

export function click(lanes: HTMLElement, x: number, y: number): void {
  pointerDown(lanes, x, y);
  pointerUp(lanes, x, y);
}

export function selectClipByHeader(lanes: HTMLElement, x: number, y = 12): void {
  click(lanes, x, y);
}

export function installRuler(width = 990): HTMLElement {
  const ruler = screen.getByTestId("editor-ruler");
  ruler.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width,
    height: 28,
    right: width,
    bottom: 28,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return ruler;
}

export function dragTimeRange(
  lanes: HTMLElement,
  fromX: number,
  toX: number,
  y: number,
): void {
  pointerDown(lanes, fromX, y);
  fireEvent.pointerMove(lanes, { pointerId: 1, clientX: toX, clientY: y });
  pointerUp(lanes, toX, y);
}
