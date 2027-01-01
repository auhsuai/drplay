// @vitest-environment jsdom
import { makeDated } from "./testUtils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { FullRecentView } from "./FullRecentView";

describe("FullRecentView sourceKind transport", () => {
  afterEach(() => {
    cleanup();
  });

  it("passes the track source as DriveItem.sourceKind", () => {
    render(
      <FullRecentView
        recent={[
          {
            ...makeDated("t1", "Alpha"),
            source: "telegram",
          },
        ]}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="tok"
      />,
    );
    expect(
      screen.getByTestId("song-card").getAttribute("data-source-kind"),
    ).toBe("telegram");
  });
});
