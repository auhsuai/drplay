import { describe, expect, it } from "vitest";
import { buildSportsMatchContextItemIds } from "./sportsMatchContext";

describe("sports match context menu items", () => {
  const now = 1_800_000_000_000;
  const base = { status: "upcoming", kickoff: now + 3_600_000 };

  it("offers watch + record for live matches, and stop record when recording", () => {
    expect(
      buildSportsMatchContextItemIds({ ...base, status: "live" }, now, {
        hasRecording: false,
        hasActiveSchedule: false,
      }),
    ).toEqual(["watch", "record"]);
    expect(
      buildSportsMatchContextItemIds({ ...base, status: "halftime" }, now, {
        hasRecording: true,
        hasActiveSchedule: false,
      }),
    ).toEqual(["watch", "stop_record"]);
  });

  it("offers schedule add/cancel for upcoming matches", () => {
    expect(
      buildSportsMatchContextItemIds(base, now, {
        hasRecording: false,
        hasActiveSchedule: false,
      }),
    ).toEqual(["watch", "schedule"]);
    expect(
      buildSportsMatchContextItemIds(base, now, {
        hasRecording: false,
        hasActiveSchedule: true,
      }),
    ).toEqual(["watch", "cancel_schedule"]);
  });

  it("offers nothing for finished matches", () => {
    expect(
      buildSportsMatchContextItemIds(
        { ...base, status: "finished", kickoff: now - 3_600_000 },
        now,
        { hasRecording: false, hasActiveSchedule: false },
      ),
    ).toEqual([]);
  });
});
