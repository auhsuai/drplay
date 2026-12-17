// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EDITOR_SETTINGS,
  type EditorSettings,
} from "../../audioEditor/settings";
import { EditorSettingsDialog } from "./EditorSettingsDialog";

function renderDialog(
  overrides: Partial<EditorSettings> = {},
  onChange = vi.fn(),
) {
  const settings: EditorSettings = { ...DEFAULT_EDITOR_SETTINGS, ...overrides };
  const view = render(
    <EditorSettingsDialog
      settings={settings}
      onChange={onChange}
      onClose={() => undefined}
    />,
  );
  return { ...view, settings, onChange };
}

describe("EditorSettingsDialog workspace retention", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("offers Never/5/10/30 minutes/1/2 hours/Custom with 5 minutes default", () => {
    renderDialog();
    const select = screen.getByLabelText("Keep workspace files");
    expect(select).toHaveValue("5m");
    const options = Array.from(select.querySelectorAll("option")).map(
      (option) => [option.value, option.textContent],
    );
    expect(options).toEqual([
      ["never", "Never"],
      ["5m", "5 minutes"],
      ["10m", "10 minutes"],
      ["30m", "30 minutes"],
      ["1h", "1 hour"],
      ["2h", "2 hours"],
      ["custom", "Custom"],
    ]);
    expect(screen.queryByLabelText("Custom retention hours")).toBeNull();
  });

  it("selects a preset without touching custom seconds or other settings", () => {
    const onChange = vi.fn();
    renderDialog(
      {
        fitTrackHeight: true,
        workspaceRetention: "5m",
        workspaceRetentionCustomSeconds: 5400,
        workspaceRetentionTouched: false,
      },
      onChange,
    );
    fireEvent.change(screen.getByLabelText("Keep workspace files"), {
      target: { value: "2h" },
    });
    expect(onChange).toHaveBeenCalledWith({
      ...DEFAULT_EDITOR_SETTINGS,
      fitTrackHeight: true,
      workspaceRetention: "2h",
      workspaceRetentionCustomSeconds: 5400,
      workspaceRetentionTouched: true,
    });
  });

  it("shows hh:mm inputs for Custom and updates only the custom row", () => {
    const onChange = vi.fn();
    const { rerender, settings } = renderDialog(
      {
        workspaceRetention: "custom",
        workspaceRetentionCustomSeconds: 300,
        workspaceRetentionTouched: true,
      },
      onChange,
    );
    const hours = screen.getByLabelText("Custom retention hours");
    const minutes = screen.getByLabelText("Custom retention minutes");
    expect(hours).toHaveValue(0);
    expect(minutes).toHaveValue(5);
    fireEvent.change(hours, { target: { value: "1" } });
    expect(onChange).toHaveBeenLastCalledWith({
      ...settings,
      workspaceRetentionCustomSeconds: 3900,
      workspaceRetentionTouched: true,
    });
    const next = onChange.mock.calls[0]?.[0] as EditorSettings;
    rerender(
      <EditorSettingsDialog
        settings={next}
        onChange={onChange}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByLabelText("Custom retention hours")).toHaveValue(1);
    expect(screen.getByLabelText("Custom retention minutes")).toHaveValue(5);
    fireEvent.change(screen.getByLabelText("Custom retention minutes"), {
      target: { value: "30" },
    });
    expect(onChange).toHaveBeenLastCalledWith({
      ...next,
      workspaceRetentionCustomSeconds: 5400,
      workspaceRetentionTouched: true,
    });
  });

  it("clamps custom entries to 00:01..24:00 and keeps presets untouched", () => {
    const onChange = vi.fn();
    const { rerender } = renderDialog(
      {
        fitTrackHeight: true,
        rememberTrackHeight: false,
        workspaceRetention: "custom",
        workspaceRetentionCustomSeconds: 300,
        workspaceRetentionTouched: false,
      },
      onChange,
    );
    fireEvent.change(screen.getByLabelText("Custom retention hours"), {
      target: { value: "24" },
    });
    expect(onChange).toHaveBeenLastCalledWith({
      fitTrackHeight: true,
      rememberTrackHeight: false,
      workspaceRetention: "custom",
      workspaceRetentionCustomSeconds: 86400,
      workspaceRetentionTouched: true,
      workspaceRetentionNoticeDismissed: false,
    });
    const clamped = onChange.mock.calls[
      onChange.mock.calls.length - 1
    ]?.[0] as EditorSettings;
    rerender(
      <EditorSettingsDialog
        settings={clamped}
        onChange={onChange}
        onClose={() => undefined}
      />,
    );
    onChange.mockClear();
    fireEvent.change(screen.getByLabelText("Custom retention hours"), {
      target: { value: "0" },
    });
    expect(onChange).toHaveBeenLastCalledWith({
      ...clamped,
      workspaceRetentionCustomSeconds: 60,
      workspaceRetentionTouched: true,
    });
  });

  it("keeps touched false for non-retention toggles and hides custom for Never", () => {
    const onChange = vi.fn();
    renderDialog(
      {
        workspaceRetention: "custom",
        workspaceRetentionCustomSeconds: 300,
        workspaceRetentionTouched: false,
      },
      onChange,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Fit track height" }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        fitTrackHeight: true,
        workspaceRetentionTouched: false,
      }),
    );
    onChange.mockClear();
    fireEvent.change(screen.getByLabelText("Keep workspace files"), {
      target: { value: "never" },
    });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceRetention: "never",
        workspaceRetentionTouched: true,
      }),
    );
    const next = onChange.mock.calls[0]?.[0] as EditorSettings;
    cleanup();
    render(
      <EditorSettingsDialog
        settings={next}
        onChange={onChange}
        onClose={() => undefined}
      />,
    );
    expect(screen.queryByLabelText("Custom retention hours")).toBeNull();
  });
});
