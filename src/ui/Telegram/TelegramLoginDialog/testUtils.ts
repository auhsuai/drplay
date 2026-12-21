import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, vi } from "vitest";
import { createElement } from "react";
import { TelegramLoginDialog } from "./index";
import { NewFolderModal } from "../../MainContent/components/NewFolderModal";
import type {
  TelegramCodeRequestResult,
  TelegramProfile,
} from "../../../utils/telegram";

export const profile: TelegramProfile = {
  id: 42,
  firstName: "An",
  lastName: null,
  fullName: "An",
  username: "an",
  avatarDataUrl: null,
};

export function meta(
  overrides: Partial<TelegramCodeRequestResult> = {},
): TelegramCodeRequestResult {
  return {
    flowId: "flow-1",
    codeType: "sms",
    codeLength: 5,
    timeoutSecs: 0,
    nextCodeType: null,
    emailPattern: null,
    ...overrides,
  };
}

export function renderDialog() {
  const onClose = vi.fn();
  const onConnected = vi.fn();
  render(createElement(TelegramLoginDialog, { open: true, onClose, onConnected }));
  return { onClose, onConnected };
}

export async function submitPhone(phone = "912345678") {
  fireEvent.change(screen.getByLabelText("Phone number"), {
    target: { value: phone },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send code" }));
  await waitFor(() => {
    expect(screen.getByLabelText("Login code")).toBeInTheDocument();
  });
}

export interface DialogShellClasses {
  overlay: string;
  panel: string;
  input: string;
  primary: string;
  cancel: string;
}

export function captureCreateFolderDialogClasses(): DialogShellClasses {
  render(
    createElement(NewFolderModal, {
      isOpen: true,
      onClose: vi.fn(),
      onCreate: vi.fn(),
      isCreating: false,
    }),
  );
  const panel = screen.getByRole("dialog");
  const dialog = within(panel);
  const classes: DialogShellClasses = {
    overlay: panel.parentElement?.className ?? "",
    panel: panel.className,
    input: panel.querySelector("input")?.className ?? "",
    cancel: dialog.getByRole("button", { name: "Cancel" }).className,
    primary: dialog.getByRole("button", { name: "Create" }).className,
  };
  cleanup();
  return classes;
}

export function expectMatchCreateFolderDialog(
  ref: DialogShellClasses,
  primaryName: string,
) {
  const panel = screen.getByRole("dialog");
  expect(panel.className).toBe(ref.panel);
  expect(panel.parentElement?.className).toBe(ref.overlay);
  const dialog = within(panel);
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  expect(cancel.className).toBe(ref.cancel);
  const primary = dialog.getByRole("button", { name: primaryName });
  expect(primary.className).toBe(ref.primary);
  expect(primary.className).not.toContain("w-full");
  const inputs = Array.from(panel.querySelectorAll("input"));
  expect(inputs.length).toBeGreaterThan(0);
  for (const input of inputs) {
    if (
      input.parentElement?.querySelector(
        '[data-testid="telegram-country-flag"]',
      )
    ) {
      // Country-code input reserves right padding for the embedded flag.
      expect(input.className).toBe(`${ref.input} pr-11`);
    } else {
      expect(input.className).toBe(ref.input);
    }
  }
}
