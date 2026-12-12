import { describe, expect, it } from "vitest";
import {
  SEEK_TIME_LABEL_FLOOR_CH,
  SEEK_TIME_LABEL_FLOOR_PX,
  seekTimeLabelMinWidth,
} from "./seekTimeLabel";

describe("seekTimeLabelMinWidth", () => {
  it("reserves the 52px floor for a short total (4 chars stays at the floor)", () => {
    expect(seekTimeLabelMinWidth("3:45")).toBe("max(52px, 5ch)");
  });

  it("grows with an hour-long total (8 chars)", () => {
    expect(seekTimeLabelMinWidth("15:33:42")).toBe("max(52px, 8ch)");
  });

  it("grows again for an absurd 4-field value (10 chars)", () => {
    expect(seekTimeLabelMinWidth("1:19:35:59")).toBe("max(52px, 10ch)");
  });

  it("never drops below the floor for 0:00 and the unknown-total placeholder", () => {
    expect(seekTimeLabelMinWidth("0:00")).toBe("max(52px, 5ch)");
    expect(seekTimeLabelMinWidth("--:--")).toBe("max(52px, 5ch)");
  });

  it("keeps the exported floor constants in sync with the string it builds", () => {
    expect(seekTimeLabelMinWidth("")).toBe(
      `max(${String(SEEK_TIME_LABEL_FLOOR_PX)}px, ${String(
        SEEK_TIME_LABEL_FLOOR_CH,
      )}ch)`,
    );
  });
});
