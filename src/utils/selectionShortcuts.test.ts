// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { isSelectAllShortcut, isTextEntryTarget } from "./selectionShortcuts";

describe("isTextEntryTarget", () => {
  it("returns false for null and non-text elements", () => {
    expect(isTextEntryTarget(null)).toBe(false);
    expect(isTextEntryTarget(document.createElement("div"))).toBe(false);
    expect(isTextEntryTarget(document.createElement("button"))).toBe(false);
    expect(isTextEntryTarget(document.createElement("a"))).toBe(false);
  });

  it("treats a default input (no type) as a text entry", () => {
    const input = document.createElement("input");
    expect(isTextEntryTarget(input)).toBe(true);
    input.setAttribute("type", "text");
    expect(isTextEntryTarget(input)).toBe(true);
  });

  it.each([
    "text",
    "search",
    "email",
    "password",
    "url",
    "tel",
    "number",
    "date",
    "datetime-local",
    "time",
    "month",
    "week",
  ])("treats input[type=%s] as a text entry", (type) => {
    const input = document.createElement("input");
    input.setAttribute("type", type);
    expect(isTextEntryTarget(input)).toBe(true);
  });

  it.each([
    "checkbox",
    "radio",
    "button",
    "submit",
    "reset",
    "file",
    "image",
    "range",
    "color",
    "hidden",
  ])("does not treat input[type=%s] as a text entry", (type) => {
    const input = document.createElement("input");
    input.setAttribute("type", type);
    expect(isTextEntryTarget(input)).toBe(false);
  });

  it("treats textarea as a text entry", () => {
    expect(isTextEntryTarget(document.createElement("textarea"))).toBe(true);
  });

  it("treats contenteditable true and plaintext-only as text entries", () => {
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    expect(isTextEntryTarget(editable)).toBe(true);

    const plaintextOnly = document.createElement("div");
    plaintextOnly.setAttribute("contenteditable", "plaintext-only");
    expect(isTextEntryTarget(plaintextOnly)).toBe(true);

    const upper = document.createElement("div");
    upper.setAttribute("contenteditable", "TRUE");
    expect(isTextEntryTarget(upper)).toBe(true);
  });

  it("does not treat contenteditable=false as a text entry", () => {
    const div = document.createElement("div");
    div.setAttribute("contenteditable", "false");
    expect(isTextEntryTarget(div)).toBe(false);
  });
});

function keydown(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent("keydown", init);
}

describe("isSelectAllShortcut", () => {
  it("accepts Ctrl+A and Cmd/Meta+A", () => {
    expect(isSelectAllShortcut(keydown({ key: "a", ctrlKey: true }))).toBe(
      true,
    );
    expect(isSelectAllShortcut(keydown({ key: "a", metaKey: true }))).toBe(
      true,
    );
  });

  it("accepts the upper-case key spelling (CapsLock/Shift-modifier reporting)", () => {
    expect(isSelectAllShortcut(keydown({ key: "A", ctrlKey: true }))).toBe(
      true,
    );
    expect(isSelectAllShortcut(keydown({ key: "A", metaKey: true }))).toBe(
      true,
    );
  });

  it("rejects extra modifiers", () => {
    expect(
      isSelectAllShortcut(keydown({ key: "a", ctrlKey: true, shiftKey: true })),
    ).toBe(false);
    expect(
      isSelectAllShortcut(keydown({ key: "a", ctrlKey: true, altKey: true })),
    ).toBe(false);
    expect(
      isSelectAllShortcut(keydown({ key: "a", metaKey: true, shiftKey: true })),
    ).toBe(false);
    expect(
      isSelectAllShortcut(keydown({ key: "a", metaKey: true, altKey: true })),
    ).toBe(false);
  });

  it("rejects missing Ctrl/Meta, Alt variants, plain A and IME composition", () => {
    expect(isSelectAllShortcut(keydown({ key: "a", altKey: true }))).toBe(
      false,
    );
    expect(isSelectAllShortcut(keydown({ key: "a" }))).toBe(false);
    expect(isSelectAllShortcut(keydown({ key: "A" }))).toBe(false);
    expect(
      isSelectAllShortcut(
        keydown({ key: "a", ctrlKey: true, isComposing: true }),
      ),
    ).toBe(false);
  });

  it("rejects other keys even with Ctrl", () => {
    expect(isSelectAllShortcut(keydown({ key: "b", ctrlKey: true }))).toBe(
      false,
    );
    expect(isSelectAllShortcut(keydown({ key: "Enter", ctrlKey: true }))).toBe(
      false,
    );
  });

  it("does not prevent default or stop propagation on the event", () => {
    const event = keydown({
      key: "a",
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    const preventDefault = vi.spyOn(event, "preventDefault");
    const stopPropagation = vi.spyOn(event, "stopPropagation");
    expect(isSelectAllShortcut(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(stopPropagation).not.toHaveBeenCalled();
  });
});
