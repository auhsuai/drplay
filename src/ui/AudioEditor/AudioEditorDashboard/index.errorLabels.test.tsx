// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchWithAuthMock = vi.fn();

vi.mock("../../../utils/apiClient", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/apiClient")>();
  return {
    ...actual,
    fetchWithAuth: (...args: unknown[]) =>
      fetchWithAuthMock(...args) as Promise<Response>,
  };
});
vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import i18n from "../../../i18n";
import { normalizeDashboardSettings, saveDashboardSettings, type DashboardSettings } from "../../../audioEditor/settings";
import { AudioEditorDashboard } from "./index";
function Harness({
  initial,
  token = TOKEN,
  onPatch,
}: {
  initial: DashboardSettings;
  token?: string | null;
  onPatch?: (patch: Partial<DashboardSettings>) => void;
}) {
  const [settings, setSettings] = useState(initial);
  const settingsRef = useRef(initial);
  const handleChange = (patch: Partial<DashboardSettings>) => {
    onPatch?.(patch);
    const next = normalizeDashboardSettings({
      ...settingsRef.current,
      ...patch,
    });
    settingsRef.current = next;
    setSettings(next);
    saveDashboardSettings(next);
  };
  return (
    <AudioEditorDashboard
      settings={settings}
      onChange={handleChange}
      token={token}
    />
  );
}
import { TOKEN, ID1, ID2, jsonResponse, getResponse, emptyInitial } from "./testUtils";

describe("AudioEditorDashboard folder fields", () => {
  beforeEach(async () => {
    localStorage.clear();
    fetchWithAuthMock.mockReset();
    await i18n.changeLanguage("en");
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    await i18n.changeLanguage("en");
  });
  it("renders folder errors on the label row above every input, not beside it, with stable row height and truncation", async () => {
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${ID2}`)) {
        return Promise.resolve(jsonResponse({ error: {} }, 404));
      }
      return Promise.resolve(jsonResponse({ files: [] }));
    });
    render(<Harness initial={emptyInitial()} />);
    const sourceInput = screen.getByLabelText("Source folder");
    const dubInput = screen.getByLabelText("Dub folder");
    const exportInput = screen.getByLabelText("Export folder");

    fireEvent.change(sourceInput, { target: { value: "Missing/path" } });
    fireEvent.blur(sourceInput);
    fireEvent.change(dubInput, { target: { value: ID2 } });
    fireEvent.blur(dubInput);
    fireEvent.change(exportInput, { target: { value: ID2 } });
    fireEvent.blur(exportInput);

    for (const [id, label, input, expectedText] of [
      [
        "dashboard-source-folder",
        "Source folder",
        sourceInput,
        "Path not found",
      ],
      [
        "dashboard-dub-folder",
        "Dub folder",
        dubInput,
        "Folder ID not found or you don't have access",
      ],
      [
        "dashboard-export-folder",
        "Export folder",
        exportInput,
        "Folder ID not found or you don't have access",
      ],
    ] as const) {
      const error = await screen.findByTestId(`${id}-error`);
      expect(error).toHaveTextContent(expectedText);
      expect(error).toHaveAttribute("role", "alert");
      expect(error).toHaveAttribute("id", `${id}-error`);
      expect(error).toHaveAttribute("title", expectedText);
      expect(error.className).toContain("text-red-400");
      expect(error.className).toContain("truncate");
      expect(error.className).toContain("min-w-0");

      const labelEl = screen.getByText(label);
      const labelRow = labelEl.parentElement;
      expect(labelRow).not.toBeNull();
      expect(labelRow).toBe(screen.getByTestId(`${id}-label-row`));
      expect(error.parentElement).toBe(labelRow);
      expect(labelRow?.className).toContain("h-5");
      expect(labelEl.className).toContain("shrink-0");
      expect(labelRow?.contains(input)).toBe(false);
      expect(input.parentElement?.contains(error)).toBe(false);
      expect(
        labelRow !== null &&
          (labelRow.compareDocumentPosition(input) &
            Node.DOCUMENT_POSITION_FOLLOWING) !==
            0,
      ).toBe(true);

      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input).toHaveAttribute("aria-describedby", `${id}-error`);
      expect(screen.queryByTestId(`${id}-valid`)).toBeNull();
      expect(screen.queryByTestId(`${id}-path`)).toBeNull();
    }
  });

  it("translates folder errors through i18n and updates when the language changes", async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ files: [] }));
    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Source folder");
    fireEvent.change(input, { target: { value: "Missing/path" } });
    fireEvent.blur(input);

    expect(await screen.findByText("Path not found")).toBeVisible();
    const labelRow = screen.getByTestId("dashboard-source-folder-label-row");
    expect(labelRow).toHaveTextContent("Source folder");
    expect(labelRow).toHaveTextContent("Path not found");
    expect(screen.queryByTestId("dashboard-source-folder-path")).toBeNull();

    await act(async () => {
      await i18n.changeLanguage("vi");
    });
    expect(await screen.findByText("Đường dẫn không tồn tại")).toBeVisible();
    expect(screen.queryByText("Path not found")).toBeNull();
    expect(labelRow).toHaveTextContent("Đường dẫn không tồn tại");

    await act(async () => {
      await i18n.changeLanguage("en");
    });
    expect(await screen.findByText("Path not found")).toBeVisible();
    expect(screen.queryByText("Đường dẫn không tồn tại")).toBeNull();
  });

  it("keeps the same label-row height when valid, with no error and the resolved path still on the label row", async () => {
    const link = `https://drive.google.com/drive/folders/${ID1}`;
    fetchWithAuthMock.mockImplementation((url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/files/${ID1}`)) {
        return Promise.resolve(getResponse(ID1, "DubFolder"));
      }
      return Promise.resolve(jsonResponse({ error: {} }, 404));
    });
    render(<Harness initial={emptyInitial()} />);
    const input = screen.getByLabelText("Dub folder");
    const labelEl = screen.getByText("Dub folder");
    const labelRow = screen.getByTestId("dashboard-dub-folder-label-row");
    expect(labelRow.className).toContain("h-5");
    expect(labelRow.textContent).toBe("Dub folder");

    fireEvent.change(input, { target: { value: link } });
    fireEvent.blur(input);
    await screen.findByTestId("dashboard-dub-folder-valid");

    expect(screen.queryByTestId("dashboard-dub-folder-error")).toBeNull();
    expect(labelRow.className).toContain("h-5");
    expect(labelRow.textContent).toBe("Dub folder: /DubFolder");
    const path = screen.getByTestId("dashboard-dub-folder-path");
    expect(labelRow.contains(path)).toBe(true);
    expect(labelEl.parentElement).toBe(labelRow);
    expect(screen.getByTestId("dashboard-dub-folder-valid").parentElement).toBe(
      input.parentElement,
    );
    expect(input).toHaveAttribute("aria-invalid", "false");
    expect(input).not.toHaveAttribute("aria-describedby");
  });
});
