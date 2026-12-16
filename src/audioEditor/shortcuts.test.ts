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

  it("matches the spec 6.1/6.2 shortcut table exactly", () => {
    expect(matchEditorShortcut(key(" "))).toBe("toggle-playback");
    expect(matchEditorShortcut(key("i", { ctrlKey: true }))).toBe("split-clip");
    expect(matchEditorShortcut(key("j", { ctrlKey: true }))).toBe("join-clips");
    // Ctrl+Shift+P opens Pitch and Speed, never plays selection.
    expect(
      matchEditorShortcut(key("P", { ctrlKey: true, shiftKey: true })),
    ).toBe("pitch-speed");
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
    // Ctrl+L silences the selection.
    expect(matchEditorShortcut(key("l", { ctrlKey: true }))).toBe(
      "silence-selection",
    );
    expect(matchEditorShortcut(key("t", { ctrlKey: true }))).toBe("trim");
    // S activates the split tool (not solo).
    expect(matchEditorShortcut(key("s"))).toBe("split-tool");
    expect(matchEditorShortcut(key("a", { ctrlKey: true }))).toBe("select-all");
    // F2 renames the selected clip (not the track).
    expect(matchEditorShortcut(key("F2"))).toBe("rename-clip");
    // Alt+Up/Down pitch ±1 semitone (never move tracks).
    expect(matchEditorShortcut(key("ArrowUp", { altKey: true }))).toBe(
      "pitch-up",
    );
    expect(matchEditorShortcut(key("ArrowDown", { altKey: true }))).toBe(
      "pitch-down",
    );
    expect(matchEditorShortcut(key("=", { ctrlKey: true }))).toBe("zoom-in");
    expect(matchEditorShortcut(key("-", { ctrlKey: true }))).toBe("zoom-out");
  });

  it("ignores unrelated keys and plain letters", () => {
    expect(matchEditorShortcut(key("z"))).toBeNull();
    expect(matchEditorShortcut(key("Escape"))).toBeNull();
    expect(matchEditorShortcut(key("k", { ctrlKey: true }))).toBeNull();
    expect(matchEditorShortcut(key("ArrowUp"))).toBeNull();
    expect(matchEditorShortcut(key("p", { ctrlKey: true }))).toBeNull();
  });
});
