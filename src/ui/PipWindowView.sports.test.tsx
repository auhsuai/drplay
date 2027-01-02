// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import en from "../locales/en/translation.json";
import { mountView, publish } from "./pipWindowViewTestUtils";

describe("PipWindowView — live sports", () => {
  it("shows LIVE + clock and hides seek/time and prev/next", async () => {
    await mountView();
    await publish({
      isLive: true,
      liveClock: "34'",
      liveStatus: "live",
      duration: 0,
      currentTime: 0,
    });

    expect(screen.getByTestId("sports-live-badge")).toBeTruthy();
    expect(screen.getByTestId("sports-live-clock").textContent).toBe("34'");
    expect(screen.queryByTestId("pip-time-display")).toBeNull();
    expect(screen.queryByTestId("pip-time-current")).toBeNull();
    expect(screen.queryByRole("button", { name: en.player.prev })).toBeNull();
    expect(screen.queryByRole("button", { name: en.player.next })).toBeNull();
  });
});
