import { describe, expect, it } from "vitest";
import { matchEditorShortcut } from "./shortcuts";
import type { EditorKeyEvent } from "./shortcuts";

function key(
  k: string,
  modifiers: Partial<EditorKeyEvent> = {},
): EditorKeyEvent {
  return {
    key: k,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...modifiers,
  };
}

describe("matchEditorShortcut", () => {
  it("matches dashboard and export chords", () => {
    expect(
      matchEditorShortcut(key("F", { ctrlKey: true, shiftKey: true })),
    ).toBe("toggle-dashboard");
    expect(
      matchEditorShortcut(key("E", { ctrlKey: true, shiftKey: true })),
    ).toBe("export");
  });

  it("matches transport and editing shortcuts from the spec", () => {
    expect(matchEditorShortcut(key(" "))).toBe("toggle-playback");
    expect(matchEditorShortcut(key("i", { ctrlKey: true }))).toBe("split-clip");
    expect(matchEditorShortcut(key("j", { ctrlKey: true }))).toBe("join-clips");
    expect(
      matchEditorShortcut(key("P", { ctrlKey: true, shiftKey: true })),
    ).toBe("play-selection");
    expect(matchEditorShortcut(key("z", { ctrlKey: true }))).toBe("undo");
    expect(
      matchEditorShortcut(key("Z", { ctrlKey: true, shiftKey: true })),
    ).toBe("redo");
    expect(matchEditorShortcut(key("c", { ctrlKey: true }))).toBe("copy");
    expect(matchEditorShortcut(key("v", { ctrlKey: true }))).toBe("paste");
    expect(matchEditorShortcut(key("x", { ctrlKey: true }))).toBe("cut");
    expect(matchEditorShortcut(key("Delete"))).toBe("delete-selection");
    expect(matchEditorShortcut(key("Delete", { shiftKey: true }))).toBe(
      "ripple-delete",
    );
    expect(matchEditorShortcut(key("d", { ctrlKey: true }))).toBe("duplicate");
    expect(matchEditorShortcut(key("l", { ctrlKey: true }))).toBe(
      "toggle-loop",
    );
    expect(matchEditorShortcut(key("t", { ctrlKey: true }))).toBe("trim");
    expect(matchEditorShortcut(key("s"))).toBe("solo-selected");
    expect(matchEditorShortcut(key("a", { ctrlKey: true }))).toBe("select-all");
    expect(matchEditorShortcut(key("F2"))).toBe("rename-track");
    expect(matchEditorShortcut(key("ArrowUp", { altKey: true }))).toBe(
      "move-track-up",
    );
    expect(matchEditorShortcut(key("ArrowDown", { altKey: true }))).toBe(
      "move-track-down",
    );
    expect(matchEditorShortcut(key("=", { ctrlKey: true }))).toBe("zoom-in");
    expect(matchEditorShortcut(key("-", { ctrlKey: true }))).toBe("zoom-out");
  });

  it("ignores unrelated keys and plain letters", () => {
    expect(matchEditorShortcut(key("z"))).toBeNull();
    expect(matchEditorShortcut(key("Escape"))).toBeNull();
    expect(matchEditorShortcut(key("k", { ctrlKey: true }))).toBeNull();
  });
});
