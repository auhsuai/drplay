// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import { captureError } from "../utils/errorLog";
import {
  EPISODE_STATUS_KEY,
  dispatchEpisodeStatus,
  episodeVisualStatus,
  getEpisodeStatus,
  getEpisodeStatusSnapshot,
  resetEpisodeStatusStoreForTests,
  subscribeEpisodeStatus,
  transitionEpisodeStatus,
  type EpisodeStatusEvent,
  type EpisodeStatusState,
} from "./episodeStatus";

const STATES: readonly EpisodeStatusState[] = [
  "unopened",
  "opened",
  "edited",
  "exported",
  "edited_after_export",
];

const EVENTS: readonly EpisodeStatusEvent[] = [
  "OPEN",
  "EDIT",
  "REVERT",
  "EXPORT_CONFIRMED",
  "ADJUST_VOLUME",
];

const EXPECTED: Record<
  EpisodeStatusState,
  Record<EpisodeStatusEvent, EpisodeStatusState>
> = {
  unopened: {
    OPEN: "opened",
    EDIT: "unopened",
    REVERT: "unopened",
    EXPORT_CONFIRMED: "unopened",
    ADJUST_VOLUME: "unopened",
  },
  opened: {
    OPEN: "opened",
    EDIT: "edited",
    REVERT: "opened",
    EXPORT_CONFIRMED: "exported",
    ADJUST_VOLUME: "opened",
  },
  edited: {
    OPEN: "edited",
    EDIT: "edited",
    REVERT: "opened",
    EXPORT_CONFIRMED: "exported",
    ADJUST_VOLUME: "edited",
  },
  exported: {
    OPEN: "exported",
    EDIT: "edited_after_export",
    REVERT: "exported",
    EXPORT_CONFIRMED: "exported",
    ADJUST_VOLUME: "exported",
  },
  edited_after_export: {
    OPEN: "edited_after_export",
    EDIT: "edited_after_export",
    REVERT: "exported",
    EXPORT_CONFIRMED: "exported",
    ADJUST_VOLUME: "edited_after_export",
  },
};

describe("episode status finite state machine", () => {
  it.each(
    STATES.flatMap((state) =>
      EVENTS.map((event) => [state, event, EXPECTED[state][event]] as const),
    ),
  )("transitions %s on %s to %s", (state, event, expected) => {
    expect(transitionEpisodeStatus(state, event)).toBe(expected);
  });

  it("keeps the state on invalid events or unknown persisted states", () => {
    expect(
      transitionEpisodeStatus("opened", "UNKNOWN" as EpisodeStatusEvent),
    ).toBe("opened");
    expect(
      transitionEpisodeStatus("legacy" as EpisodeStatusState, "OPEN"),
    ).toBe("legacy");
  });

  it("maps internal states to the four visual statuses", () => {
    expect(episodeVisualStatus("unopened")).toBe("unopened");
    expect(episodeVisualStatus("opened")).toBe("opened");
    expect(episodeVisualStatus("edited")).toBe("editing");
    expect(episodeVisualStatus("edited_after_export")).toBe("editing");
    expect(episodeVisualStatus("exported")).toBe("exported");
  });

  it("supports the export-then-edit-then-undo-then-redo lifecycle", () => {
    let state: EpisodeStatusState = "unopened";
    const fire = (event: EpisodeStatusEvent) => {
      state = transitionEpisodeStatus(state, event);
      return state;
    };
    expect(fire("OPEN")).toBe("opened");
    expect(fire("EDIT")).toBe("edited");
    expect(fire("EXPORT_CONFIRMED")).toBe("exported");
    expect(fire("EDIT")).toBe("edited_after_export");
    expect(fire("REVERT")).toBe("exported");
    expect(fire("EDIT")).toBe("edited_after_export");
  });
});

describe("episode status store persistence", () => {
  beforeEach(() => {
    localStorage.clear();
    resetEpisodeStatusStoreForTests();
    vi.mocked(captureError).mockClear();
  });

  afterEach(() => {
    resetEpisodeStatusStoreForTests();
    vi.restoreAllMocks();
  });

  it("persists state transitions per episode and reloads them from storage", () => {
    expect(getEpisodeStatus(271)).toBe("unopened");
    dispatchEpisodeStatus(271, "OPEN");
    expect(getEpisodeStatus(271)).toBe("opened");
    expect(
      JSON.parse(localStorage.getItem(EPISODE_STATUS_KEY) ?? "{}"),
    ).toEqual({ "271": "opened" });
    expect(getEpisodeStatus(272)).toBe("unopened");

    resetEpisodeStatusStoreForTests();
    expect(getEpisodeStatus(271)).toBe("opened");
  });

  it("ignores no-op events and null episodes without writing storage", () => {
    dispatchEpisodeStatus(null, "OPEN");
    expect(localStorage.getItem(EPISODE_STATUS_KEY)).toBeNull();
    const listener = vi.fn();
    const unsubscribe = subscribeEpisodeStatus(listener);
    dispatchEpisodeStatus(271, "OPEN");
    expect(listener).toHaveBeenCalledTimes(1);
    const before = getEpisodeStatusSnapshot();
    dispatchEpisodeStatus(271, "ADJUST_VOLUME");
    dispatchEpisodeStatus(271, "OPEN");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getEpisodeStatusSnapshot()).toBe(before);
    unsubscribe();
    dispatchEpisodeStatus(271, "EDIT");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("falls back to unopened when storage is corrupt or holds unknown states", () => {
    localStorage.setItem(EPISODE_STATUS_KEY, "{broken json");
    resetEpisodeStatusStoreForTests();
    expect(getEpisodeStatus(271)).toBe("unopened");
    expect(getEpisodeStatusSnapshot()).toEqual({});
    expect(captureError).toHaveBeenCalled();

    localStorage.setItem(
      EPISODE_STATUS_KEY,
      JSON.stringify({
        "271": "bogus",
        "272": "exported",
        "bad-key": 42,
      }),
    );
    resetEpisodeStatusStoreForTests();
    expect(getEpisodeStatus(271)).toBe("unopened");
    expect(getEpisodeStatus(272)).toBe("exported");
    expect(getEpisodeStatusSnapshot()).toEqual({ "272": "exported" });
  });

  it("keeps the in-memory state when storage writes fail", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    expect(() => {
      dispatchEpisodeStatus(271, "OPEN");
    }).not.toThrow();
    expect(getEpisodeStatus(271)).toBe("opened");
    expect(captureError).toHaveBeenCalled();
  });
});
