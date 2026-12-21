import { act, screen } from "@testing-library/react";
import { vi } from "vitest";

export function dispatchKey(
  key: string,
  mods: Partial<KeyboardEventInit> = {},
): void {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...mods }),
    );
  });
}

export function installRuler(width = 990): {
  ruler: HTMLElement;
  capture: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
} {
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
  const capture = vi.fn();
  const release = vi.fn();
  HTMLElement.prototype.setPointerCapture = capture;
  HTMLElement.prototype.releasePointerCapture = release;
  return { ruler, capture, release };
}

export function readEditorState(): {
  selection: unknown;
  selectedClipIds: string[];
  clips: unknown[];
  selectedTrackId: string | null;
} {
  const raw = screen.getByTestId("editor-edl-state").textContent ?? "{}";
  return JSON.parse(raw) as {
    selection: unknown;
    selectedClipIds: string[];
    clips: unknown[];
    selectedTrackId: string | null;
  };
}
