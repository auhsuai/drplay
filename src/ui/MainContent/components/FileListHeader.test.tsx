// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { FileListHeader } from "./FileListHeader";

// Column-header sort state machine mirrors the Trash screen (TrashScreen.test
// "Trash header sorting"): aria-sort lives on the columnheader wrapper, a
// click on an inactive column applies that column's default direction, a
// click on the active column toggles the " desc" suffix.
describe("FileListHeader sorting", () => {
  afterEach(() => {
    cleanup();
  });

  it("default modifiedTime desc: Date column aria-sort=descending with indicator, others none", () => {
    render(
      <FileListHeader sortOption="modifiedTime desc" onSortChange={vi.fn()} />,
    );

    expect(
      screen.getByRole("columnheader", { name: "drive.col_name" }),
    ).toHaveAttribute("aria-sort", "none");
    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(
      screen.getByRole("columnheader", { name: "drive.col_size" }),
    ).toHaveAttribute("aria-sort", "none");

    // Exactly one blue-disc indicator (on the active column only).
    expect(
      document.querySelectorAll(".bg-brand-primary.rounded-full"),
    ).toHaveLength(1);
  });

  it("click Name (inactive) applies ascending default: onSortChange('name')", () => {
    const onSortChange = vi.fn();
    render(
      <FileListHeader
        sortOption="modifiedTime desc"
        onSortChange={onSortChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "drive.col_name" }));
    expect(onSortChange).toHaveBeenCalledWith("name");
  });

  it("click Name (active asc) toggles to desc: onSortChange('name desc')", () => {
    const onSortChange = vi.fn();
    render(<FileListHeader sortOption="name" onSortChange={onSortChange} />);

    fireEvent.click(screen.getByRole("button", { name: "drive.col_name" }));
    expect(onSortChange).toHaveBeenCalledWith("name desc");
  });

  it("click Size (inactive) applies largest-first default: onSortChange('size desc')", () => {
    const onSortChange = vi.fn();
    render(<FileListHeader sortOption="name" onSortChange={onSortChange} />);

    fireEvent.click(screen.getByRole("button", { name: "drive.col_size" }));
    expect(onSortChange).toHaveBeenCalledWith("size desc");
  });

  it("click Size (active desc) toggles to asc: onSortChange('size')", () => {
    const onSortChange = vi.fn();
    render(
      <FileListHeader sortOption="size desc" onSortChange={onSortChange} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "drive.col_size" }));
    expect(onSortChange).toHaveBeenCalledWith("size");
  });

  it("click Date (inactive) applies newest-first default: onSortChange('modifiedTime desc')", () => {
    const onSortChange = vi.fn();
    render(<FileListHeader sortOption="name" onSortChange={onSortChange} />);

    fireEvent.click(
      screen.getByRole("button", { name: "drive.col_date_modified" }),
    );
    expect(onSortChange).toHaveBeenCalledWith("modifiedTime desc");
  });

  it("unknown sortOption (garbage LS value): all columns aria-sort=none, no indicator", () => {
    render(<FileListHeader sortOption="name_natural" onSortChange={vi.fn()} />);

    for (const label of [
      "drive.col_name",
      "drive.col_date_modified",
      "drive.col_size",
    ]) {
      expect(screen.getByRole("columnheader", { name: label })).toHaveAttribute(
        "aria-sort",
        "none",
      );
    }
    expect(
      document.querySelectorAll(".bg-brand-primary.rounded-full"),
    ).toHaveLength(0);
  });

  it("renders columnheader wrappers even without onSortChange (defensive, buttons still present)", () => {
    render(<FileListHeader sortOption="modifiedTime desc" />);

    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toHaveAttribute("aria-sort", "descending");
    // The buttons are the keyboard-activatable controls; the guard lives at
    // the MainContent render site (only mounted when a callback is wired).
    expect(
      screen.getByRole("button", { name: "drive.col_date_modified" }),
    ).not.toBeNull();
  });

  it("dateLabel prop overrides the Date column label (Recent view 'Last played')", () => {
    render(
      <FileListHeader
        sortOption="modifiedTime desc"
        onSortChange={vi.fn()}
        dateLabel="Last played"
      />,
    );

    expect(screen.getByRole("button", { name: "Last played" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "drive.col_date_modified" }),
    ).toBeNull();
  });

  it("without dateLabel the Date column keeps the My Drive label (default untouched)", () => {
    render(<FileListHeader sortOption="modifiedTime desc" />);

    expect(
      screen.getByRole("button", { name: "drive.col_date_modified" }),
    ).toBeTruthy();
  });
});

// The Date COLUMN and the date SORT control are two separate concerns: a view
// may hide the column and still needs to sort by date. When the column is
// hidden the header therefore renders one 36px icon button in the trailing
// actions track (LIST_ACTIONS_TRACK — the same width as the row's MoreMenu box),
// so it adds no width and stays aligned with the rows.
describe("FileListHeader showDateColumn (per-view Date column toggle)", () => {
  afterEach(() => {
    cleanup();
  });

  const sortByDateButton = (): HTMLElement | null =>
    screen.queryByRole("button", { name: "drive.sort_by_date" });

  it("default (prop omitted): the Date columnheader is still rendered", () => {
    render(
      <FileListHeader sortOption="modifiedTime desc" onSortChange={vi.fn()} />,
    );

    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toHaveAttribute("aria-sort", "descending");
  });

  it("showDateColumn={false}: no Date columnheader, Name/Size keep their own aria-sort", () => {
    render(
      <FileListHeader
        sortOption="name"
        onSortChange={vi.fn()}
        showDateColumn={false}
      />,
    );

    expect(
      screen.queryByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toBeNull();
    expect(
      screen.getByRole("columnheader", { name: "drive.col_name" }),
    ).toHaveAttribute("aria-sort", "ascending");
    expect(
      screen.getByRole("columnheader", { name: "drive.col_size" }),
    ).toHaveAttribute("aria-sort", "none");
    // The Date column's sortable button goes with its column.
    expect(
      screen.queryByRole("button", { name: "drive.col_date_modified" }),
    ).toBeNull();
  });

  it("showDateColumn={false}: the actions-track sort-by-date button keeps date sorting alive", () => {
    const onSortChange = vi.fn();
    render(
      <FileListHeader
        sortOption="name"
        onSortChange={onSortChange}
        showDateColumn={false}
      />,
    );

    const button = sortByDateButton();
    expect(button).not.toBeNull();
    expect(button?.getAttribute("aria-label")).toBe("drive.sort_by_date");
    expect(button?.getAttribute("title")).toBe("drive.sort_by_date");
    // 36px box inside the 36px actions track (no width added, no row misalign).
    expect(button?.className).toContain("w-9");
    expect(button?.className).toContain("h-9");

    // Inactive → that column's default direction (newest first).
    fireEvent.click(button as HTMLElement);
    expect(onSortChange).toHaveBeenCalledWith("modifiedTime desc");
  });

  it("showDateColumn={false}: active date sort flips direction from the icon button", () => {
    const onSortChange = vi.fn();
    render(
      <FileListHeader
        sortOption="modifiedTime desc"
        onSortChange={onSortChange}
        showDateColumn={false}
      />,
    );

    fireEvent.click(sortByDateButton() as HTMLElement);
    expect(onSortChange).toHaveBeenCalledWith("modifiedTime");
  });

  it("showDateColumn={false}: the icon reflects the date sort state", () => {
    const { unmount } = render(
      <FileListHeader
        sortOption="name"
        onSortChange={vi.fn()}
        showDateColumn={false}
      />,
    );
    expect(document.querySelector(".lucide-arrow-up-down")).not.toBeNull();

    unmount();
    render(
      <FileListHeader
        sortOption="modifiedTime desc"
        onSortChange={vi.fn()}
        showDateColumn={false}
      />,
    );
    expect(document.querySelector(".lucide-arrow-down")).not.toBeNull();

    cleanup();
    render(
      <FileListHeader
        sortOption="modifiedTime"
        onSortChange={vi.fn()}
        showDateColumn={false}
      />,
    );
    expect(document.querySelector(".lucide-arrow-up")).not.toBeNull();
  });

  it("showDateColumn={false} without onSortChange: plain aria-hidden spacer, no dead button", () => {
    render(<FileListHeader sortOption="name" showDateColumn={false} />);

    expect(sortByDateButton()).toBeNull();
    expect(
      document.querySelector('[class*="w-9"][aria-hidden="true"]'),
    ).not.toBeNull();
  });

  it("showDateColumn={true}: no second sort-by-date control next to the column", () => {
    render(
      <FileListHeader
        sortOption="modifiedTime desc"
        onSortChange={vi.fn()}
        showDateColumn
      />,
    );

    expect(sortByDateButton()).toBeNull();
    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toBeTruthy();
  });
});
