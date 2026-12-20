// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRACK_COLOR_PALETTE } from "../../../audioEditor/trackColors";
import {
  getTrackLevelStyle,
  type TrackVisualLevel,
} from "../../../audioEditor/theme";
import i18n from "../../../i18n";
import { AudioEditorScreen } from "./index";
import { dispatchKey, readEditorState } from "./testUtils";

describe("AudioEditorScreen workspace", () => {
  beforeEach(async () => {
    localStorage.clear();
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows three visual levels: selected, normal, and muted", () => {
    render(<AudioEditorScreen />);

    const track271 = screen.getByTestId("editor-track-271_dub");
    const track272 = screen.getByTestId("editor-track-272_dub");
    const track273 = screen.getByTestId("editor-track-273_dub");
    expect(track271).toHaveAttribute("data-level", "selected");
    expect(track272).toHaveAttribute("data-level", "normal");
    expect(track273).toHaveAttribute("data-level", "muted");
  });

  it("shows each track color as an accent bar readable at all three levels", () => {
    render(<AudioEditorScreen />);
    const expected = [
      ["271_dub", "selected", TRACK_COLOR_PALETTE[0]],
      ["272_dub", "normal", TRACK_COLOR_PALETTE[1]],
      ["273_dub", "muted", TRACK_COLOR_PALETTE[2]],
    ] as const;
    for (const [id, level, color] of expected) {
      const panel = screen.getByTestId(`editor-track-${id}`);
      expect(panel).toHaveAttribute("data-level", level);
      expect(panel).toHaveAttribute("data-color", color);
      const swatch = screen.getByTestId(`editor-track-color-${id}`);
      expect(swatch.parentElement).toBe(panel);
      expect(swatch).toHaveAttribute("aria-hidden", "true");
      expect(swatch).toHaveStyle({ background: color });
    }
  });

  it("tints each track panel with the track color for every visual level", () => {
    render(<AudioEditorScreen />);
    expect(screen.getByTestId("editor-track-271_dub")).toHaveStyle({
      background: "#702c29",
    });
    expect(screen.getByTestId("editor-track-272_dub")).toHaveStyle({
      background: "#372416",
    });
    expect(screen.getByTestId("editor-track-273_dub")).toHaveStyle({
      background: "#17150e",
    });
  });

  it("moves the selected track panel level and per-track tint when another track is selected", () => {
    render(<AudioEditorScreen />);
    const track271 = screen.getByTestId("editor-track-271_dub");
    const track272 = screen.getByTestId("editor-track-272_dub");
    const track273 = screen.getByTestId("editor-track-273_dub");
    expect(track271).toHaveAttribute("data-level", "selected");
    expect(track272).toHaveAttribute("data-level", "normal");
    expect(track273).toHaveAttribute("data-level", "muted");
    expect(track271).toHaveStyle({ background: "#702c29" });
    expect(track272).toHaveStyle({ background: "#372416" });
    expect(track273).toHaveStyle({ background: "#17150e" });
    expect(track271.style.boxShadow).toBe("");
    expect(track272.style.boxShadow).toBe("");
    const border = screen.getByTestId("editor-selected-track-border");
    expect(border).toHaveAttribute("data-track-id", "271_dub");
    expect(border.style.top).toBe("28px");

    fireEvent.click(within(track272).getByRole("button", { name: "272_dub" }));
    expect(track271).toHaveAttribute("data-level", "normal");
    expect(track272).toHaveAttribute("data-level", "selected");
    expect(track273).toHaveAttribute("data-level", "muted");
    expect(track271.style.boxShadow).toBe("");
    expect(track272.style.boxShadow).toBe("");
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    const movedBorder = screen.getByTestId("editor-selected-track-border");
    expect(movedBorder).toHaveAttribute("data-track-id", "272_dub");
    expect(movedBorder.style.top).toBe("124px");
    expect(track271).toHaveStyle({ background: "#421b19" });
    expect(track272).toHaveStyle({ background: "#5e3c24" });
    expect(track273).toHaveStyle({ background: "#17150e" });
  });

  it("renders one continuous rounded, non-layout border overlay that survives muted selected", () => {
    render(<AudioEditorScreen />);
    const track271 = screen.getByTestId("editor-track-271_dub");
    const track273 = screen.getByTestId("editor-track-273_dub");
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    const border = screen.getByTestId("editor-selected-track-border");
    expect(border).toHaveAttribute("data-track-id", "271_dub");
    expect(border.style.position).toBe("absolute");
    expect(border.style.pointerEvents).toBe("none");
    expect(border.style.top).toBe("28px");
    expect(border.style.height).toBe("96px");
    expect(border.style.borderWidth).toBe("2px");
    expect(border.style.borderStyle).toBe("solid");
    expect(border.style.borderRadius).toBe("6px");
    expect(border.style.border).toMatch(
      /2px solid (#7eb1ff|rgb\(126,\s*177,\s*255\))/i,
    );
    expect(Number(border.style.zIndex)).toBeGreaterThan(0);
    expect(track271.contains(border)).toBe(false);
    expect(track271.style.boxShadow).toBe("");
    expect(track273.style.boxShadow).toBe("");

    // Select a muted track: content stays dim, the border stays crisp on top.
    fireEvent.click(within(track273).getByRole("button", { name: "273_dub" }));
    expect(track273).toHaveAttribute("data-level", "muted");
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    const mutedBorder = screen.getByTestId("editor-selected-track-border");
    expect(mutedBorder).toHaveAttribute("data-track-id", "273_dub");
    expect(mutedBorder.style.top).toBe("220px");
    expect(mutedBorder.style.opacity).toBe("");
    expect(mutedBorder.style.borderWidth).toBe("2px");
    expect(mutedBorder.style.borderRadius).toBe("6px");
    const mutedContent = track273.querySelector("div");
    expect(mutedContent?.style.opacity).toBe("0.8");
  });

  it("keeps a single border on the selected track when multiple clips across tracks are selected", () => {
    render(<AudioEditorScreen />);
    dispatchKey("a", { ctrlKey: true });
    expect(readEditorState().selectedClipIds).toHaveLength(4);
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    expect(screen.getByTestId("editor-selected-track-border")).toHaveAttribute(
      "data-track-id",
      "271_dub",
    );
    fireEvent.click(
      within(screen.getByTestId("editor-track-272_dub")).getByRole("button", {
        name: "272_dub",
      }),
    );
    expect(screen.getAllByTestId("editor-selected-track-border")).toHaveLength(
      1,
    );
    const border = screen.getByTestId("editor-selected-track-border");
    expect(border).toHaveAttribute("data-track-id", "272_dub");
    expect(border.style.top).toBe("124px");
  });

  it("updates panel tint immediately across mute, solo, unmute and multi-clip selection", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);
    const panel = (id: string) => screen.getByTestId(`editor-track-${id}`);
    const expectLevel = (
      id: string,
      color: string,
      level: TrackVisualLevel,
    ) => {
      expect(panel(id)).toHaveAttribute("data-level", level);
      expect(panel(id)).toHaveStyle({
        background: getTrackLevelStyle(color, level).panelBackground,
      });
    };
    const [red, orange, yellow] = TRACK_COLOR_PALETTE;
    expectLevel("271_dub", red, "selected");
    expectLevel("272_dub", orange, "normal");
    expectLevel("273_dub", yellow, "muted");

    fireEvent.click(
      within(panel("272_dub")).getByRole("button", { name: "272_dub" }),
    );
    expectLevel("271_dub", red, "normal");
    expectLevel("272_dub", orange, "selected");
    expectLevel("273_dub", yellow, "muted");

    await user.click(screen.getByRole("button", { name: "Mute 272_dub" }));
    expectLevel("271_dub", red, "normal");
    expectLevel("272_dub", orange, "muted");
    expectLevel("273_dub", yellow, "muted");

    await user.click(screen.getByRole("button", { name: "Solo 271_dub" }));
    expectLevel("271_dub", red, "normal");
    expectLevel("272_dub", orange, "muted");
    expectLevel("273_dub", yellow, "muted");

    fireEvent.click(
      within(panel("271_dub")).getByRole("button", { name: "271_dub" }),
    );
    expectLevel("271_dub", red, "selected");
    expectLevel("272_dub", orange, "muted");
    expectLevel("273_dub", yellow, "muted");

    await user.click(screen.getByRole("button", { name: "Mute 272_dub" }));
    expectLevel("272_dub", orange, "muted");
    await user.click(screen.getByRole("button", { name: "Solo 271_dub" }));
    expectLevel("271_dub", red, "selected");
    expectLevel("272_dub", orange, "normal");
    expectLevel("273_dub", yellow, "muted");

    dispatchKey("a", { ctrlKey: true });
    expect(readEditorState().selectedClipIds).toHaveLength(4);
    expect(screen.getByTestId("editor-lanes")).toHaveAttribute(
      "data-selected-clips",
      "271_dub-1,al_271,272_dub-1,273_dub-1",
    );
    expectLevel("271_dub", red, "selected");
    expectLevel("272_dub", orange, "normal");
    expectLevel("273_dub", yellow, "muted");
  });

  it("applies mute beats solo and solo silences other tracks", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);

    // Solo 272: selected 271 gets silenced (muted level), 272 lights up.
    await user.click(screen.getByRole("button", { name: "Solo 272_dub" }));
    expect(screen.getByTestId("editor-track-271_dub")).toHaveAttribute(
      "data-level",
      "muted",
    );
    expect(screen.getByTestId("editor-track-272_dub")).toHaveAttribute(
      "data-level",
      "normal",
    );

    // 273 starts muted (mute beats solo); unmute it, then solo it too:
    // multiple solos stay lit; 271 stays dim.
    await user.click(screen.getByRole("button", { name: "Mute 273_dub" }));
    await user.click(screen.getByRole("button", { name: "Solo 273_dub" }));
    expect(screen.getByTestId("editor-track-273_dub")).toHaveAttribute(
      "data-level",
      "normal",
    );

    // Mute 272 beats its own solo -> dim.
    await user.click(screen.getByRole("button", { name: "Mute 272_dub" }));
    expect(screen.getByTestId("editor-track-272_dub")).toHaveAttribute(
      "data-level",
      "muted",
    );
  });

  it("keeps mute and solo exclusive per track with undo and redo", async () => {
    const user = userEvent.setup();
    render(<AudioEditorScreen />);
    const mute271 = screen.getByRole("button", { name: "Mute 271_dub" });
    const solo271 = screen.getByRole("button", { name: "Solo 271_dub" });

    await user.click(solo271);
    expect(solo271).toHaveAttribute("aria-pressed", "true");
    expect(mute271).toHaveAttribute("aria-pressed", "false");

    await user.click(mute271);
    expect(mute271).toHaveAttribute("aria-pressed", "true");
    expect(solo271).toHaveAttribute("aria-pressed", "false");

    await user.click(mute271);
    expect(mute271).toHaveAttribute("aria-pressed", "false");
    expect(solo271).toHaveAttribute("aria-pressed", "false");

    dispatchKey("z", { ctrlKey: true });
    expect(mute271).toHaveAttribute("aria-pressed", "true");
    expect(solo271).toHaveAttribute("aria-pressed", "false");

    dispatchKey("z", { ctrlKey: true });
    expect(mute271).toHaveAttribute("aria-pressed", "false");
    expect(solo271).toHaveAttribute("aria-pressed", "true");

    dispatchKey("Z", { ctrlKey: true, shiftKey: true });
    expect(mute271).toHaveAttribute("aria-pressed", "true");
    expect(solo271).toHaveAttribute("aria-pressed", "false");

    const solo272 = screen.getByRole("button", { name: "Solo 272_dub" });
    const solo273 = screen.getByRole("button", { name: "Solo 273_dub" });
    const mute273 = screen.getByRole("button", { name: "Mute 273_dub" });
    await user.click(solo271);
    expect(mute271).toHaveAttribute("aria-pressed", "false");
    expect(solo271).toHaveAttribute("aria-pressed", "true");
    await user.click(solo272);
    await user.click(solo273);
    expect(solo272).toHaveAttribute("aria-pressed", "true");
    expect(solo273).toHaveAttribute("aria-pressed", "true");
    expect(mute273).toHaveAttribute("aria-pressed", "false");

    await user.click(mute271);
    expect(mute271).toHaveAttribute("aria-pressed", "true");
    expect(solo271).toHaveAttribute("aria-pressed", "false");
    expect(solo272).toHaveAttribute("aria-pressed", "true");
    expect(solo273).toHaveAttribute("aria-pressed", "true");
  });
});
