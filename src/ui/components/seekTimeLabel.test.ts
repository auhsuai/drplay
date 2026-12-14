import { describe, expect, it } from "vitest";
import {
  SEEK_TIME_LABEL_FLOOR_CH,
  SEEK_TIME_LABEL_FLOOR_PX,
  seekTimeLabelMinWidth,
} from "./seekTimeLabel";

describe("seekTimeLabelMinWidth", () => {
  it("reserves the 52px / 5ch floor for every string up to `10:00`", () => {
    // The floor IS the bar's pre-existing benchmark for `10:00`: a short
    // value must not shrink the box, or the rail would move on the first
    // tick of a track whose total is long.
    expect(SEEK_TIME_LABEL_FLOOR_PX).toBe(52);
    expect(SEEK_TIME_LABEL_FLOOR_CH).toBe(5);

    expect(seekTimeLabelMinWidth("0:00")).toBe("max(52px, 5ch)");
    expect(seekTimeLabelMinWidth("9:59")).toBe("max(52px, 5ch)");
  });

  it("keeps the floor for `10:00` — a fifth character does not widen the box", () => {
    expect(seekTimeLabelMinWidth("10:00").length).toBeGreaterThan(0);
    expect(seekTimeLabelMinWidth("10:00")).toBe("max(52px, 5ch)");
  });

  it("grows with an hour-long total (`1:02:03` = 7ch)", () => {
    expect(seekTimeLabelMinWidth("1:02:03")).toBe("max(52px, 7ch)");
  });

  it("grows with a two-digit hour total (`13:19:35` = 8ch)", () => {
    expect(seekTimeLabelMinWidth("13:19:35")).toBe("max(52px, 8ch)");
  });
});
