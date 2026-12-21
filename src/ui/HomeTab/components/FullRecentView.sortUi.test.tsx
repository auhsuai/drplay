// @vitest-environment jsdom
import { makeTrack, makeDated } from "./testUtils";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FullRecentView } from "./FullRecentView";
import type { Track } from "../../../types";
import type { RecentItem } from "../recentView";

describe("FullRecentView sort UI (FileListHeader columns)", () => {
  afterEach(() => {
    cleanup();
  });

  function renderRecent(tracks: RecentItem[]) {
    render(
      <FullRecentView
        recent={tracks}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="token"
      />,
    );
  }

  const cardOrder = () =>
    screen
      .getAllByTestId("song-card")
      .map((el) => el.getAttribute("data-item-id"));

  const headerButton = (name: string) => screen.getByRole("button", { name });

  it("renders cards in newest-first input order by default with active Date column", () => {
    renderRecent([
      makeDated("new", "Newest", 300),
      makeDated("mid", "Middle", 200),
      makeDated("old", "Oldest", 100),
    ]);
    expect(cardOrder()).toEqual(["new", "mid", "old"]);
    // Default sortOption "modifiedTime desc": Date column active descending
    // with exactly one indicator; other columns inert.
    expect(
      screen.getByRole("columnheader", { name: "Last played" }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute(
      "aria-sort",
      "none",
    );
    expect(screen.getByRole("columnheader", { name: "Size" })).toHaveAttribute(
      "aria-sort",
      "none",
    );
    expect(
      document.querySelectorAll(".bg-brand-primary.rounded-full"),
    ).toHaveLength(1);
  });

  it("names the search input for assistive tech", () => {
    renderRecent([makeDated("a", "Alpha", 100)]);
    expect(screen.getByRole("textbox", { name: "Search…" })).toBeTruthy();
  });

  it("renders exactly 3 sortable column headers", () => {
    renderRecent([makeDated("a", "Alpha", 100)]);
    expect(headerButton("Name")).toBeTruthy();
    expect(headerButton("Last played")).toBeTruthy();
    expect(headerButton("Size")).toBeTruthy();
  });

  it("click Size (inactive) applies largest-first default: size desc", async () => {
    renderRecent([
      makeDated("a", "Alpha", 100, 50),
      makeDated("b", "Bravo"),
      makeDated("c", "Charlie", 100, 10),
    ]);
    const user = userEvent.setup();
    await user.click(headerButton("Size"));
    expect(cardOrder()).toEqual(["a", "c", "b"]);
    expect(screen.getByRole("columnheader", { name: "Size" })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
  });

  it("click Size again (active desc) toggles to ascending", async () => {
    renderRecent([
      makeDated("a", "Alpha", 100, 50),
      makeDated("b", "Bravo"),
      makeDated("c", "Charlie", 100, 10),
    ]);
    const user = userEvent.setup();
    await user.click(headerButton("Size"));
    expect(cardOrder()).toEqual(["a", "c", "b"]);
    await user.click(headerButton("Size"));
    expect(cardOrder()).toEqual(["c", "a", "b"]);
    expect(screen.getByRole("columnheader", { name: "Size" })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
  });

  it("click Name (inactive) applies A-Z default, click again toggles Z-A", async () => {
    renderRecent([
      makeDated("b", "Bravo", 100),
      makeDated("a", "Alpha", 200),
      makeDated("c", "Charlie", 300),
    ]);
    const user = userEvent.setup();
    await user.click(headerButton("Name"));
    expect(cardOrder()).toEqual(["a", "b", "c"]);
    expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
    await user.click(headerButton("Name"));
    expect(cardOrder()).toEqual(["c", "b", "a"]);
    expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
  });

  it("click Date (active desc default) toggles to oldest-first, click again restores", async () => {
    renderRecent([
      makeDated("new", "Newest", 300),
      makeDated("mid", "Middle", 200),
      makeDated("old", "Oldest", 100),
    ]);
    const user = userEvent.setup();
    await user.click(headerButton("Last played"));
    expect(cardOrder()).toEqual(["old", "mid", "new"]);
    expect(
      screen.getByRole("columnheader", { name: "Last played" }),
    ).toHaveAttribute("aria-sort", "ascending");
    await user.click(headerButton("Last played"));
    expect(cardOrder()).toEqual(["new", "mid", "old"]);
    expect(
      screen.getByRole("columnheader", { name: "Last played" }),
    ).toHaveAttribute("aria-sort", "descending");
  });

  it("click Date while Name is active applies newest-first (inactive Date default desc)", async () => {
    renderRecent([
      makeDated("new", "Alpha", 300),
      makeDated("mid", "Beta", 200),
      makeDated("old", "Gamma", 100),
    ]);
    const user = userEvent.setup();
    await user.click(headerButton("Name"));
    expect(cardOrder()).toEqual(["new", "mid", "old"]);
    await user.click(headerButton("Last played"));
    expect(cardOrder()).toEqual(["new", "mid", "old"]);
    expect(
      screen.getByRole("columnheader", { name: "Last played" }),
    ).toHaveAttribute("aria-sort", "descending");
    expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute(
      "aria-sort",
      "none",
    );
  });

  it("sorts by real viewDate (not array position) after the default view", () => {
    // Array order = oldest first; real dates say "d" is newest.
    renderRecent([
      makeDated("o1", "Old 1", 100),
      makeDated("o2", "Old 2", 200),
      makeDated("d", "Dated", 300),
    ]);
    expect(cardOrder()).toEqual(["d", "o2", "o1"]);
  });

  it("applies search filter first, then sort (filtered-out tracks stay gone)", async () => {
    renderRecent([
      makeDated("x", "Zen", 100),
      makeDated("y", "Alpha", 200),
      makeDated("z", "Zulu", 300),
    ]);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText("Search…"), "z");
    expect(cardOrder()).toEqual(["z", "x"]);
    await user.click(headerButton("Name"));
    expect(cardOrder()).toEqual(["x", "z"]);
    expect(screen.getAllByTestId("song-card")).toHaveLength(2);
  });

  it("matches Vietnamese titles diacritics-insensitively in search", async () => {
    renderRecent([
      makeDated("noi", "Nỗi buồn", 100),
      makeDated("zen", "Zen", 200),
    ]);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText("Search…"), "noi");
    expect(cardOrder()).toEqual(["noi"]);
  });

  it("renders zero items on an empty list without crashing (header still present)", () => {
    renderRecent([]);
    expect(screen.queryAllByTestId("song-card").length).toBe(0);
    expect(headerButton("Name")).toBeTruthy();
    expect(headerButton("Last played")).toBeTruthy();
    expect(headerButton("Size")).toBeTruthy();
  });

  it("date-less tracks pin to the bottom of the Date sort in both directions", async () => {
    renderRecent([
      makeDated("none", "No Date"),
      makeDated("new", "Newest", 300),
      makeDated("old", "Oldest", 100),
    ]);
    expect(cardOrder()).toEqual(["new", "old", "none"]);
    const user = userEvent.setup();
    await user.click(headerButton("Last played"));
    expect(cardOrder()).toEqual(["old", "new", "none"]);
  });

  it("shows the real date per row via the SongCard Date cell (both label variants)", () => {
    // Recent Files view (no title prop): "Last played" header, createdAt date.
    // (Local-time rendering: 2024-12-31T16:00Z = 01/01/2025 in Asia/Saigon CI.)
    renderRecent([makeDated("t1", "Song One", 1735689600000)]);
    expect(screen.getByText("Last played")).toBeTruthy();
    expect(screen.getByTestId("card-date").textContent).toBe("01/01/2025");
  });

  it("Recently Added view (title prop) keeps the 'Date modified' label", () => {
    render(
      <FullRecentView
        recent={[makeDated("t1", "Song One", 1735689600000)]}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="token"
        title="Recently Added"
      />,
    );
    expect(screen.getByText("Date modified")).toBeTruthy();
    expect(screen.queryByText("Last played")).toBeNull();
    expect(screen.getByTestId("card-date").textContent).toBe("01/01/2025");
  });

  it("rows without a date render the em-dash placeholder in the Date cell", () => {
    renderRecent([makeDated("t1", "Song One")]);
    expect(screen.getByTestId("card-date").textContent).toBe("—");
  });
});


describe("FullRecentView search clear + empty states (P2-11-1 / P2-11-4)", () => {
  afterEach(() => {
    cleanup();
  });

  function renderRecent(tracks: Track[]) {
    render(
      <FullRecentView
        recent={tracks}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="token"
      />,
    );
  }

  it("clear search button has an accessible name and resets the query", async () => {
    renderRecent([makeTrack("a", "Alpha")]);
    const user = userEvent.setup();
    const input = screen.getByPlaceholderText("Search…");
    await user.type(input, "alp");
    expect((input as HTMLInputElement).value).toBe("alp");

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect((input as HTMLInputElement).value).toBe("");
  });

  it("shows the no-results message when a search matches nothing", async () => {
    renderRecent([makeTrack("a", "Alpha")]);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText("Search…"), "zzz");

    expect(screen.getByText("No matching items found.")).toBeTruthy();
    expect(screen.queryAllByTestId("song-card").length).toBe(0);
  });

  it("shows the empty-list message when there are no tracks and no search", () => {
    renderRecent([]);
    expect(screen.getByText("Nothing played yet")).toBeTruthy();
  });
});
