import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { vi } from "vitest";
import type { ThemeType } from "../../hooks/useTheme";
import { createElement } from "react";
import { TrashScreen } from "./TrashScreen";

export const LONG_PATH = "C:\\Users\\thinkpad\\Desktop\\Antigravity\\drplay\\Music";
export const SHORT_PATH = "C:\\Music";

export const baseProps = {
  theme: "dark" as ThemeType,
  setTheme: vi.fn(),
  minimizeToTray: false,
  setMinimizeToTray: vi.fn(),
  setShowFolderSelection: vi.fn(),
  setShowTrashScreen: vi.fn(),
  configSync: null,
  onRetryConfigSync: vi.fn<() => Promise<void>>(),
};

export function renderScreen() {
  return render(createElement(TrashScreen, { token: "test-token", onClose: vi.fn() }));
}

// Rows are flat divs without a button role: find the container structurally.
export function rowFor(name: string): HTMLElement {
  const row = screen.getByText(name).closest('[data-testid="trash-row"]');
  if (row === null) throw new Error(`row for ${name} not found`);
  return row as HTMLElement;
}

export function rowCheckbox(name: string): HTMLInputElement {
  return screen.getByRole<HTMLInputElement>("checkbox", { name });
}

// Destructive actions ask through the in-app ConfirmDialog, not window.confirm
// (the Tauri dialog plugin shadows window.confirm with an async shim that
// invokes a command the Rust plugin no longer registers, so it can never
// resolve). The modal is found by the title it derives from the action, and
// driven through the buttons it actually renders.
export function confirmModal(title: string): HTMLElement {
  return screen.getByRole("dialog", { name: title });
}

export function clickModalButton(title: string, label: string) {
  fireEvent.click(
    within(confirmModal(title)).getByRole("button", { name: label }),
  );
}

// Confirm the open modal and flush the async action it starts.
export async function confirmModalAction(title: string) {
  await act(async () => {
    clickModalButton(title, "common.delete");
    await Promise.resolve();
  });
}

export function selectRow(name: string) {
  fireEvent.click(rowCheckbox(name));
}
