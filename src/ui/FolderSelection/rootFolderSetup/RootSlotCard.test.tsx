// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RootSlotCard } from "./RootSlotCard";

afterEach(() => {
  cleanup();
});

function expectStationaryRoot(row: HTMLElement) {
  expect(row.className).toContain("group");
  expect(row.className).not.toMatch(
    /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
  );
}

function expectInnerSongCardLift(className: string) {
  expect(className).toContain("transition-all");
  expect(className).toContain("duration-300");
  expect(className).toContain("hover:shadow-md");
  expect(className).toContain("group-hover:-translate-y-1");
  expect(className).toContain("active:scale-[0.98]");
}

function innerOf(row: HTMLElement): HTMLElement {
  const inner = row.firstElementChild as HTMLElement | null;
  expect(inner).not.toBeNull();
  return inner as HTMLElement;
}

describe("RootSlotCard", () => {
  it("editable row lifts on hover like a song card and stays clickable", () => {
    const onClick = vi.fn();
    render(
      <RootSlotCard
        label="Folder 1"
        folderName="Root A"
        emptyLabel="Choose"
        isEditable
        onClick={onClick}
      />,
    );

    const row = screen.getByTestId("root-slot-row");
    expectStationaryRoot(row);
    const inner = innerOf(row);
    expectInnerSongCardLift(inner.className);
    expect(inner.className).not.toContain("opacity-50");
    const button = screen.getByRole("button", { name: "Folder 1" });
    expect(button.className).toContain("cursor-pointer");
    expect(button.className).not.toContain("cursor-not-allowed");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("view-mode row lifts on hover but stays inert", () => {
    render(
      <RootSlotCard
        label="Folder 1"
        folderName="Root A"
        emptyLabel="Choose"
        onClick={vi.fn()}
      />,
    );

    const row = screen.getByTestId("root-slot-row");
    expectStationaryRoot(row);
    const inner = innerOf(row);
    expectInnerSongCardLift(inner.className);
    expect(inner.className).not.toContain("opacity-50");
    expect(screen.queryByRole("button", { name: "Folder 1" })).toBeNull();
  });

  it("disabled row keeps the hover lift, dims, and uses cursor-not-allowed", () => {
    const onClick = vi.fn();
    render(
      <RootSlotCard
        label="Folder 1"
        folderName="Root A"
        emptyLabel="Choose"
        isEditable
        disabled
        onClick={onClick}
      />,
    );

    const row = screen.getByTestId("root-slot-row");
    expectStationaryRoot(row);
    const inner = innerOf(row);
    expectInnerSongCardLift(inner.className);
    expect(inner.className).toContain("opacity-50");
    const button = screen.getByRole("button", {
      name: "Folder 1",
    });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(button.className).toContain("cursor-not-allowed");
    expect(button.className).not.toContain("cursor-pointer");
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("trailing action lives inside the lifting inner visual so it travels with the row", () => {
    render(
      <RootSlotCard
        label="Folder 1"
        folderName="Root A"
        emptyLabel="Choose"
        isEditable
        onClick={vi.fn()}
        trailingAction={<button type="button">Remove</button>}
      />,
    );

    const row = screen.getByTestId("root-slot-row");
    const inner = innerOf(row);
    const trailing = screen.getByRole("button", { name: "Remove" });
    expect(inner.contains(trailing)).toBe(true);
  });
});
