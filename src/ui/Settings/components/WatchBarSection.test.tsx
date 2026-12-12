// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../locales/en/translation.json";
import { setWatchBarLocationVisible } from "../../../utils/displaySettings";
import { WatchBarSection } from "./WatchBarSection";

// react-i18next has no initialized instance in the node test env, so resolve
// keys against the real en resources (same mock as SettingsTab.test.tsx:21-52).
vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, options?: Record<string, string | number> | string) => {
        const resolved =
          resolveKey(key) ?? (typeof options === "string" ? options : key);
        return resolved;
      },
    }),
  };
});

const AUDIO_KEY = "drplay_watch_bar_audio";
const VIDEO_KEY = "drplay_watch_bar_video";
const LIKED_KEY = "drplay_watch_bar_liked";

const MEDIA_LABELS = [
  en.settings.watch_bar_audio,
  en.settings.watch_bar_video,
] as const;
const LOCATION_LABELS = [
  en.settings.watch_bar_recent_files,
  en.settings.watch_bar_recently_added,
  en.settings.watch_bar_my_drive,
  en.settings.watch_bar_liked,
] as const;

function checkbox(name: string): HTMLInputElement {
  return screen.getByRole<HTMLInputElement>("checkbox", { name });
}

describe("WatchBarSection", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("renders the Song card heading and its description", () => {
    render(<WatchBarSection />);

    expect(
      screen.getByRole("heading", { name: en.settings.song_card }),
    ).toBeTruthy();
    expect(screen.getByText(en.settings.song_card_desc)).toBeTruthy();
  });

  it("renders exactly the six watch-bar switches, all ON by default", () => {
    render(<WatchBarSection />);

    const all = [...MEDIA_LABELS, ...LOCATION_LABELS].map((label) =>
      checkbox(label),
    );
    expect(all).toHaveLength(6);
    for (const input of all) {
      expect(input.checked).toBe(true);
    }
  });

  it("splits the switches into a two-cell media grid and a four-cell location grid", () => {
    render(<WatchBarSection />);

    const mediaGrid = screen.getByTestId("watch-bar-media-grid");
    const locationGrid = screen.getByTestId("watch-bar-location-grid");

    expect(within(mediaGrid).getAllByRole("checkbox")).toHaveLength(2);
    expect(within(locationGrid).getAllByRole("checkbox")).toHaveLength(4);
  });

  it("persists the audio switch without touching the video switch", () => {
    render(<WatchBarSection />);

    fireEvent.click(checkbox(en.settings.watch_bar_audio));

    expect(localStorage.getItem(AUDIO_KEY)).toBe("false");
    expect(checkbox(en.settings.watch_bar_audio).checked).toBe(false);
    expect(checkbox(en.settings.watch_bar_video).checked).toBe(true);
    expect(localStorage.getItem(VIDEO_KEY)).toBeNull();
  });

  it("flips the Liked location switch off and back on", () => {
    render(<WatchBarSection />);

    fireEvent.click(checkbox(en.settings.watch_bar_liked));
    expect(localStorage.getItem(LIKED_KEY)).toBe("false");
    expect(checkbox(en.settings.watch_bar_liked).checked).toBe(false);

    fireEvent.click(checkbox(en.settings.watch_bar_liked));
    expect(localStorage.getItem(LIKED_KEY)).toBe("true");
    expect(checkbox(en.settings.watch_bar_liked).checked).toBe(true);
  });

  it("follows an external write to a location switch through the hook", () => {
    render(<WatchBarSection />);

    act(() => {
      setWatchBarLocationVisible("myDrive", false);
    });

    expect(checkbox(en.settings.watch_bar_my_drive).checked).toBe(false);
  });
});
