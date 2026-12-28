import { describe, expect, it } from "vitest";
import type { StpShowRow } from "../db/db";
import { searchStpShowsLocal } from "./sieutamphimLocalSearch";

const ACCOUNT = "me@example.com";

function row(
  overrides: Partial<StpShowRow> & Pick<StpShowRow, "slug" | "title">,
): StpShowRow {
  const { slug, title, url, ...rest } = overrides;
  return {
    accountId: ACCOUNT,
    slug,
    title,
    url: url ?? `/xem-phim/${slug}/`,
    updatedAt: 1,
    ...rest,
  };
}

describe("searchStpShowsLocal", () => {
  it.each(["conan", "Conan", "  Conan   "])(
    "matches cached title case/accent/whitespace-insensitively: %s",
    (query) => {
      const rows = [row({ slug: "conan", title: "Conan" })];
      expect(searchStpShowsLocal(rows, query).map((s) => s.slug)).toEqual([
        "conan",
      ]);
    },
  );

  it.each(["tham tu", "Thám Tử", "THÁM TỬ", "  Thám   Tử  "])(
    "ignores Vietnamese diacritics: %s",
    (query) => {
      const rows = [
        row({
          slug: "tham-tu-lung-danh-conan-vietsub-phu-de",
          title: "Thám Tử Lừng Danh Conan [VietSub] Phụ Đề",
        }),
      ];
      expect(searchStpShowsLocal(rows, query).map((s) => s.slug)).toEqual([
        "tham-tu-lung-danh-conan-vietsub-phu-de",
      ]);
    },
  );

  it("matches title, slug and url fields", () => {
    const rows = [
      row({ slug: "phim-a", title: "Tuyệt A", url: "/xem-phim/phim-a/" }),
      row({
        slug: "bi-mat",
        title: "Other",
        url: "/xem-phim/watch-tien/",
      }),
    ];
    expect(searchStpShowsLocal(rows, "tuyet").map((s) => s.slug)).toEqual([
      "phim-a",
    ]);
    expect(searchStpShowsLocal(rows, "bi-mat").map((s) => s.slug)).toEqual([
      "bi-mat",
    ]);
    expect(searchStpShowsLocal(rows, "watch").map((s) => s.slug)).toEqual([
      "bi-mat",
    ]);
  });

  it("ranks startsWith before word-boundary before includes, with stable tie-break", () => {
    const rows = [
      row({ slug: "z-includes", title: "Xtien" }),
      row({ slug: "b-word", title: "Phim Tiên Nghịch" }),
      row({ slug: "c-start-b", title: "Tien B" }),
      row({ slug: "a-start-a", title: "Tien A" }),
      row({ slug: "no-match", title: "Khác" }),
    ];
    expect(searchStpShowsLocal(rows, "tien").map((s) => s.slug)).toEqual([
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
    expect(searchStpShowsLocal(rows, "tien").map((s) => s.slug)).toEqual([
      "a",
      "b",
      "z",
    ]);
  });

  it("maps cached rows to the summary shape and keeps coverPath/posters", () => {
    const rows = [
      row({
        slug: "show-a",
        title: "Show A",
        url: "/xem-phim/show-a/",
        poster: "/wp-content/themes/sieutamphim/assets/posters/show-a.webp?v=1",
        lastmod: "2026-12-01T00:00:00",
        coverPath: "C:\\covers\\show-a.webp",
      }),
    ];
    const [summary] = searchStpShowsLocal(rows, "show");
    expect(summary).toEqual({
      slug: "show-a",
      title: "Show A",
      url: "/xem-phim/show-a/",
      poster: "/wp-content/themes/sieutamphim/assets/posters/show-a.webp?v=1",
      lastmod: "2026-12-01T00:00:00",
      coverPath: "C:\\covers\\show-a.webp",
    });
    expect(summary).not.toHaveProperty("accountId");
    expect(summary).not.toHaveProperty("updatedAt");
  });

  it("returns no matches for an empty or whitespace query", () => {
    const rows = [row({ slug: "show-a", title: "Show A" })];
    expect(searchStpShowsLocal(rows, "")).toEqual([]);
    expect(searchStpShowsLocal(rows, "   ")).toEqual([]);
  });
});
