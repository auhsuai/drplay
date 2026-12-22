// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { makeTrack } from "./testUtils";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FullRecentView } from "./FullRecentView";
import { db, type DriveFile } from "../../../db/db";
import { writeDisplayFilterQuery } from "../../../utils/displayFilter";

function file(id: string, name: string, mimeType: string): DriveFile {
  return {
    id,
    name,
    mimeType,
    parentId: "root",
    trashed: false,
    isFolder: false,
    userEmail: "default",
  };
}

describe("FullRecentView display filter", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.files.bulkPut([
      file("good.flac", "good.flac", "audio/flac"),
      file("bad.mp3", "bad.mp3", "audio/mpeg"),
    ]);
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    await db.files.clear();
  });

  it("filters the full recent list live and shows only the visible count", async () => {
    const recent = [
      {
        ...makeTrack("good.flac", "Good Recent", 100),
        originalName: "good.flac",
        viewDate: 200,
      },
      {
        ...makeTrack("bad.mp3", "Bad Recent", 100),
        originalName: "bad.mp3",
        viewDate: 100,
      },
    ];
    render(
      <FullRecentView
        recent={recent}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="token"
      />,
    );
    expect(screen.getAllByText("2").length).toBeGreaterThanOrEqual(1);
    expect(
      screen
        .getAllByTestId("song-card")
        .map((card) => card.getAttribute("data-item-id")),
    ).toEqual(["good.flac", "bad.mp3"]);

    act(() => {
      writeDisplayFilterQuery("type:flac");
    });

    await waitFor(() => {
      expect(
        screen
          .getAllByTestId("song-card")
          .map((card) => card.getAttribute("data-item-id")),
      ).toEqual(["good.flac"]);
      expect(screen.getByText("1")).not.toBeNull();
    });
    expect(screen.queryByText("2")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("bad.mp3");

    act(() => {
      writeDisplayFilterQuery("");
    });
    await waitFor(() => {
      expect(
        screen
          .getAllByTestId("song-card")
          .map((card) => card.getAttribute("data-item-id")),
      ).toEqual(["good.flac", "bad.mp3"]);
    });
  });
});
