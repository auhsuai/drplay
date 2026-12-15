import { describe, it, expect } from "vitest";
import { applySelectionClick } from "./selectionRange";

const IDS = ["a", "b", "c", "d", "e"];

const ids = (selected: ReadonlySet<string>): string[] =>
  [...selected].sort((left, right) => left.localeCompare(right));

describe("applySelectionClick", () => {
  it("1. plain click selects only the clicked id and moves the anchor", () => {
    const selected = new Set(["a", "b"]);

    const result = applySelectionClick({
      orderedIds: IDS,
      selected,
      anchorId: "a",
      clickedId: "b",
      modifiers: {},
    });

    expect(ids(result.selected)).toEqual(["b"]);
    expect(result.anchorId).toBe("b");
    expect(result.action).toBe("single");
  });

  it("2. ctrl-click on an unselected id adds it and keeps every other id", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a", "c"]),
      anchorId: "a",
      clickedId: "d",
      modifiers: { ctrlKey: true },
    });

    expect(ids(result.selected)).toEqual(["a", "c", "d"]);
    expect(result.anchorId).toBe("d");
    expect(result.action).toBe("toggle");
  });

  it("3. ctrl-click on a selected id removes it but still moves the anchor", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a", "b", "c"]),
      anchorId: "a",
      clickedId: "b",
      modifiers: { ctrlKey: true },
    });

    expect(ids(result.selected)).toEqual(["a", "c"]);
    expect(result.anchorId).toBe("b");
    expect(result.action).toBe("toggle");
  });

  it("4. shift-click forward replaces the selection with the inclusive range and keeps the anchor", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a", "e"]),
      anchorId: "b",
      clickedId: "d",
      modifiers: { shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["b", "c", "d"]);
    expect(result.anchorId).toBe("b");
    expect(result.action).toBe("range-replace");
  });

  it("5. shift-click backwards uses the reversed range and keeps the anchor", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a", "e"]),
      anchorId: "d",
      clickedId: "b",
      modifiers: { shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["b", "c", "d"]);
    expect(result.anchorId).toBe("d");
    expect(result.action).toBe("range-replace");
  });

  it("6. shift-click on the anchor itself collapses the selection to that id", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a", "b", "c"]),
      anchorId: "c",
      clickedId: "c",
      modifiers: { shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["c"]);
    expect(result.anchorId).toBe("c");
    expect(result.action).toBe("range-replace");
  });

  it("7. shift-click without an anchor behaves like a plain click", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a", "e"]),
      anchorId: null,
      clickedId: "b",
      modifiers: { shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["b"]);
    expect(result.anchorId).toBe("b");
    expect(result.action).toBe("single");
  });

  it("8. shift-click with a stale anchor (gone from orderedIds) behaves like a plain click", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a", "e"]),
      anchorId: "not-there",
      clickedId: "b",
      modifiers: { shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["b"]);
    expect(result.anchorId).toBe("b");
    expect(result.action).toBe("single");
  });

  it("9. ctrl+shift-click adds the range to the current selection and keeps the anchor", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a", "e"]),
      anchorId: "b",
      clickedId: "d",
      modifiers: { ctrlKey: true, shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["a", "b", "c", "d", "e"]);
    expect(result.anchorId).toBe("b");
    expect(result.action).toBe("range-add");
  });

  it("10. ctrl+shift-click without an anchor only adds the clicked id", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a"]),
      anchorId: null,
      clickedId: "c",
      modifiers: { ctrlKey: true, shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["a", "c"]);
    expect(result.anchorId).toBe("c");
    expect(result.action).toBe("range-add");
  });

  it("11. ctrl+shift-click on an already fully selected range changes nothing but returns a new Set", () => {
    const selected = new Set(["b", "c", "d"]);

    const result = applySelectionClick({
      orderedIds: IDS,
      selected,
      anchorId: "b",
      clickedId: "d",
      modifiers: { ctrlKey: true, shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["b", "c", "d"]);
    expect(result.selected).not.toBe(selected);
    expect(result.anchorId).toBe("b");
    expect(result.action).toBe("range-add");
  });

  it("12. clicking an id that is not displayed is a noop that copies the selection", () => {
    const selected = new Set(["a", "b"]);

    const result = applySelectionClick({
      orderedIds: ["a", "b"],
      selected,
      anchorId: "a",
      clickedId: "z",
      modifiers: { shiftKey: true, ctrlKey: true },
    });

    expect(ids(result.selected)).toEqual(["a", "b"]);
    expect(result.selected).not.toBe(selected);
    expect(result.anchorId).toBe("a");
    expect(result.action).toBe("noop");
  });

  it("13. an empty orderedIds list is a noop", () => {
    const selected = new Set(["a"]);

    const result = applySelectionClick({
      orderedIds: [],
      selected,
      anchorId: "a",
      clickedId: "a",
      modifiers: {},
    });

    expect(ids(result.selected)).toEqual(["a"]);
    expect(result.selected).not.toBe(selected);
    expect(result.anchorId).toBe("a");
    expect(result.action).toBe("noop");
  });

  it("14. never mutates the incoming selection and always returns a new Set", () => {
    const selected = new Set(["a", "b"]);
    const snapshot = [...selected];

    const toggle = applySelectionClick({
      orderedIds: IDS,
      selected,
      anchorId: "a",
      clickedId: "b",
      modifiers: { ctrlKey: true },
    });
    const rangeReplace = applySelectionClick({
      orderedIds: IDS,
      selected,
      anchorId: "a",
      clickedId: "c",
      modifiers: { shiftKey: true },
    });
    const rangeAdd = applySelectionClick({
      orderedIds: IDS,
      selected,
      anchorId: "a",
      clickedId: "c",
      modifiers: { ctrlKey: true, shiftKey: true },
    });

    expect([...selected]).toEqual(snapshot);
    expect(toggle.selected).not.toBe(selected);
    expect(rangeReplace.selected).not.toBe(selected);
    expect(rangeAdd.selected).not.toBe(selected);
  });

  it("15. a one-step range selects exactly the anchor and the clicked id", () => {
    const result = applySelectionClick({
      orderedIds: ["a", "b", "c"],
      selected: new Set<string>(),
      anchorId: "a",
      clickedId: "b",
      modifiers: { shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["a", "b"]);
    expect(result.selected.size).toBe(2);
  });

  it("16. duplicate ids in orderedIds resolve to the first index without throwing", () => {
    const result = applySelectionClick({
      orderedIds: ["a", "b", "a", "c"],
      selected: new Set<string>(),
      anchorId: "a",
      clickedId: "c",
      modifiers: { shiftKey: true },
    });

    expect(ids(result.selected)).toEqual(["a", "b", "c"]);
    expect(result.anchorId).toBe("a");
    expect(result.action).toBe("range-replace");
  });

  it("17. a single-item list with no anchor and no modifiers is a plain click", () => {
    const result = applySelectionClick({
      orderedIds: ["only"],
      selected: new Set(["other"]),
      anchorId: null,
      clickedId: "only",
      modifiers: {},
    });

    expect(ids(result.selected)).toEqual(["only"]);
    expect(result.anchorId).toBe("only");
    expect(result.action).toBe("single");
  });

  it("treats metaKey (Cmd on macOS) exactly like ctrlKey", () => {
    const result = applySelectionClick({
      orderedIds: IDS,
      selected: new Set(["a"]),
      anchorId: "a",
      clickedId: "c",
      modifiers: { metaKey: true },
    });

    expect(ids(result.selected)).toEqual(["a", "c"]);
    expect(result.anchorId).toBe("c");
    expect(result.action).toBe("toggle");
  });
});
