// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../../i18n";
import { AudioEditorScreen } from "./index";
import { installRuler, readEditorState } from "./testUtils";

describe("AudioEditorScreen workspace", () => {
  beforeEach(async () => {
    localStorage.clear();
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows grab cursor on hover and drags the playhead handle while paused without selecting", () => {
    render(<AudioEditorScreen />);
    const { ruler, capture, release } = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");
    expect(committed).toHaveTextContent("86400"); // 1.8s at 80 px/s, 600 frames/px
    expect(ruler.style.cursor).toBe("default");

    // Handle at x=144px (86400 / 600): hover -> grab.
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 144,
      clientY: 20,
    });
    expect(ruler.style.cursor).toBe("grab");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 144,
      clientY: 20,
    });
    expect(capture).toHaveBeenCalledWith(1);
    expect(ruler.style.cursor).toBe("grabbing");
    expect(ruler).toHaveAttribute("data-playhead-dragging", "true");
    expect(document.body.style.cursor).toBe("grabbing");

    // Drag to x=300px -> 180000 frames (visual preview, not committed yet).
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 300,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "180000");
    expect(ruler.style.cursor).toBe("grabbing");
    expect(committed).toHaveTextContent("86400");
    expect(document.body.style.cursor).toBe("grabbing");
    const state = readEditorState();
    expect(state.selection).toBeNull();
    expect(state.selectedClipIds).toEqual([]);
    expect(state.clips).toHaveLength(4);
    expect(state.selectedTrackId).toBe("271_dub");

    fireEvent.pointerUp(ruler, {
      pointerId: 1,
      clientX: 300,
      clientY: 20,
    });
    expect(release).toHaveBeenCalledWith(1);
    expect(committed).toHaveTextContent("180000");
    expect(ruler).toHaveAttribute("data-playhead-frame", "180000");
    expect(ruler).toHaveAttribute("data-playhead-dragging", "false");
    expect(ruler.style.cursor).toBe("grab");
    expect(document.body.style.cursor).toBe("");
    expect(readEditorState().selection).toBeNull();
    expect(readEditorState().selectedClipIds).toEqual([]);

    // Moving off the handle restores the default cursor.
    fireEvent.pointerMove(ruler, { pointerId: 2, clientX: 50, clientY: 20 });
    expect(ruler.style.cursor).toBe("default");
    fireEvent.pointerMove(ruler, { pointerId: 3, clientX: 300, clientY: 20 });
    expect(ruler.style.cursor).toBe("grab");
    fireEvent.pointerLeave(ruler);
    expect(ruler.style.cursor).toBe("default");
  });

  it("clamps a dragged playhead to the valid start and end bounds", () => {
    render(<AudioEditorScreen />);
    const { ruler } = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 144,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: -500,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "0");
    fireEvent.pointerUp(ruler, {
      pointerId: 1,
      clientX: -500,
      clientY: 20,
    });
    expect(committed).toHaveTextContent("0");
    expect(ruler.style.cursor).toBe("default");

    // Handle is now at x=0; drag far past the right edge -> sample project cap 20s.
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 2,
      clientX: 0,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 2,
      clientX: 5000,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "960000");
    fireEvent.pointerUp(ruler, {
      pointerId: 2,
      clientX: 5000,
      clientY: 20,
    });
    expect(committed).toHaveTextContent("960000");
  });

  it("seeks on ruler click without starting a drag or touching selection", () => {
    render(<AudioEditorScreen />);
    const { ruler, capture } = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 240,
      clientY: 8,
    });
    expect(committed).toHaveTextContent("144000"); // 240px * 600
    expect(ruler).toHaveAttribute("data-playhead-dragging", "false");
    expect(capture).not.toHaveBeenCalled();
    expect(readEditorState().selection).toBeNull();
    expect(readEditorState().selectedClipIds).toEqual([]);

    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 300,
      clientY: 8,
    });
    expect(committed).toHaveTextContent("144000");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 2,
      clientX: 720,
      clientY: 8,
    });
    expect(committed).toHaveTextContent("432000");
  });

  it("cleans up an active playhead drag on pointer cancel and unmount", () => {
    const view = render(<AudioEditorScreen />);
    const { ruler, release } = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 144,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 300,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "180000");
    expect(document.body.style.cursor).toBe("grabbing");

    fireEvent.pointerCancel(ruler, { pointerId: 1 });
    expect(release).toHaveBeenCalledWith(1);
    expect(committed).toHaveTextContent("86400");
    expect(ruler).toHaveAttribute("data-playhead-dragging", "false");
    expect(ruler).toHaveAttribute("data-playhead-frame", "86400");
    expect(ruler.style.cursor).toBe("default");
    expect(document.body.style.cursor).toBe("");

    // Unmounting mid-drag must restore the body cursor and stop capture work.
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 2,
      clientX: 144,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 2,
      clientX: 220,
      clientY: 20,
    });
    expect(document.body.style.cursor).toBe("grabbing");
    view.unmount();
    expect(document.body.style.cursor).toBe("");
  });
});
