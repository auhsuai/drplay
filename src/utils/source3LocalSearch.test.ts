import { describe, expect, it } from "vitest";
import type { Source3ShowRow } from "../db/types";
import { searchSource3ShowsLocal } from "./source3LocalSearch";

const ACCOUNT = "me@example.com";
const SLUG = "vs3_1234567890abcdef12345678";

function row(
  overrides: Partial<Source3ShowRow> & Pick<Source3ShowRow, "slug" | "title">,
): Source3ShowRow {
  const { slug, title, ...rest } = overrides;
  return {
    accountId: ACCOUNT,
    slug,
    title,
    updatedAt: 1,
    ...rest,
  };
}

describe("searchSource3ShowsLocal", () => {
  it("matches title and originTitle but never the slug", () => {
    const rows = [
      row({ slug: SLUG, title: "Dragon Ball", originTitle: "Bola de Drac" }),
      row({ slug: "source3-show:bi-mat", title: "Other" }),
    ];
    expect(searchSource3ShowsLocal(rows, "dragon").map((s) => s.slug)).toEqual([
      SLUG,
    ]);
    expect(searchSource3ShowsLocal(rows, "bola").map((s) => s.slug)).toEqual([
      SLUG,
    ]);
    expect(searchSource3ShowsLocal(rows, "bi-mat").map((s) => s.slug)).toEqual(
      [],
    );
    expect(
      searchSource3ShowsLocal(rows, "1234567890").map((s) => s.slug),
    ).toEqual([]);
  });

  it("ignores Vietnamese diacritics and ranks startsWith before includes", () => {
    const rows = [
      row({ slug: "includes", title: "Phim Tiên Nghịch" }),
      row({ slug: "starts", title: "Tien Nghich" }),
    ];
    expect(searchSource3ShowsLocal(rows, "tiên").map((s) => s.slug)).toEqual([
      "starts",
      "includes",
    ]);
  });
});
