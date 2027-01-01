import { describe, expect, it } from "vitest";
import type { HhpandaShowRow } from "../db/db";
import { searchHhpandaShowsLocal } from "./hhpandaLocalSearch";

const ACCOUNT = "me@example.com";

function row(
  overrides: Partial<HhpandaShowRow> & Pick<HhpandaShowRow, "slug" | "title">,
): HhpandaShowRow {
  const { slug, title, ...rest } = overrides;
  return {
    accountId: ACCOUNT,
    slug,
    title,
    updatedAt: 1,
    ...rest,
  };
}

describe("searchHhpandaShowsLocal", () => {
  it.each(["tien", "tiên", "TIEN", "  Tiên   Nghịch  "])(
    "matches cached title case/accent/whitespace-insensitively: %s",
    (query) => {
      const rows = [row({ slug: "tien-nghich", title: "Tiên Nghịch" })];
      expect(searchHhpandaShowsLocal(rows, query).map((s) => s.slug)).toEqual([
        "tien-nghich",
      ]);
    },
  );

  it("matches title and enName but never the slug", () => {
    const rows = [
      row({ slug: "tien-nghich", title: "Phim A", enName: "Jade Dynasty" }),
      row({
        slug: "abc",
        title: "Other",
      }),
    ];

    expect(searchHhpandaShowsLocal(rows, "jade").map((s) => s.slug)).toEqual([
      "tien-nghich",
    ]);
    expect(searchHhpandaShowsLocal(rows, "phim").map((s) => s.slug)).toEqual([
      "tien-nghich",
    ]);
    expect(searchHhpandaShowsLocal(rows, "nghich").map((s) => s.slug)).toEqual(
      [],
    );
    expect(searchHhpandaShowsLocal(rows, "abc").map((s) => s.slug)).toEqual([]);
  });

  it("ranks startsWith before word-boundary before includes, with stable tie-break", () => {
    const rows = [
      row({ slug: "z-includes", title: "Xtieng" }),
      row({ slug: "b-word", title: "Phim Tiên Nghịch" }),
      row({ slug: "c-start-b", title: "Tien B" }),
      row({ slug: "a-start-a", title: "Tien A" }),
      row({ slug: "no-match", title: "Khác" }),
    ];

    expect(searchHhpandaShowsLocal(rows, "tien").map((s) => s.slug)).toEqual([
      "a-start-a",
      "c-start-b",
      "b-word",
      "z-includes",
    ]);
  });

  it("breaks equal ranks by title then slug", () => {
    const rows = [
      row({ slug: "b", title: "Tien" }),
      row({ slug: "a", title: "Tien" }),
      row({ slug: "z", title: "Tien A" }),
    ];

    expect(searchHhpandaShowsLocal(rows, "tien").map((s) => s.slug)).toEqual([
      "a",
      "b",
      "z",
    ]);
  });

  it("maps cached rows to the summary shape without cache-only fields", () => {
    const rows = [
      row({
        slug: "tien-nghich",
        title: "Tiên Nghịch",
        enName: "Jade Dynasty",
        modified: "2026-10-04T17:09:34",
        coverPath: "C:\\covers\\tien-nghich.jpg",
      }),
    ];

    const [summary] = searchHhpandaShowsLocal(rows, "tien");
    expect(summary).toEqual({
      slug: "tien-nghich",
      title: "Tiên Nghịch",
      enName: "Jade Dynasty",
      modified: "2026-10-04T17:09:34",
      coverPath: "C:\\covers\\tien-nghich.jpg",
    });
    expect(summary).not.toHaveProperty("accountId");
    expect(summary).not.toHaveProperty("updatedAt");
  });

  it("returns no matches for an empty or whitespace query", () => {
    const rows = [row({ slug: "tien-nghich", title: "Tiên Nghịch" })];
    expect(searchHhpandaShowsLocal(rows, "")).toEqual([]);
    expect(searchHhpandaShowsLocal(rows, "   ")).toEqual([]);
  });
});
