import { describe, expect, it } from "vitest";
import {
  matchesShowSearchFields,
  rankShowSearchFields,
} from "./webShowSearchMatch";

describe("webShowSearchMatch", () => {
  it("matches normalized title fields and rejects unrelated description text", () => {
    expect(matchesShowSearchFields(["Tiên Nghịch"], "tien nghich")).toBe(true);
    expect(matchesShowSearchFields(["Other", "Jade Dynasty"], "jade")).toBe(
      true,
    );
    expect(matchesShowSearchFields(["Phim A"], "dien vien chinh")).toBe(false);
  });

  it("ranks startsWith before word-prefix before substring", () => {
    expect(rankShowSearchFields(["Tien A"], "tien")).toBe(0);
    expect(rankShowSearchFields(["Phim Tien"], "tien")).toBe(1);
    expect(rankShowSearchFields(["Xtien"], "tien")).toBe(2);
    expect(rankShowSearchFields(["Khac"], "tien")).toBeNull();
  });
});
