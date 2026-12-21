// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { RootFolderSetupFlow } from "./RootFolderSetupFlow";
import type { RootFolder } from "../../utils/rootFolders";
import { useAuthStore } from "../../store/authStore";
import en from "../../locales/en/translation.json";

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
        if (typeof options === "object") {
          return resolved.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
            String(options[name] ?? `{{${name}}}`),
          );
        }
        return resolved;
      },
    }),
  };
});

// Slot pickers are real FolderSelectionScreen instances in production. The
// stub below exposes one deterministic button per folder so the flow tests can
// drive a slot selection (id + name) without standing up Drive.
vi.mock("./FolderSelectionScreen", () => ({
  FolderSelectionScreen: (props: {
    onSelectFolder: (folderId: string) => void;
    onSelectFolderWithName?: (folderId: string, folderName: string) => void;
    onCancel?: () => void;
    startAtDriveRoot?: boolean;
    searchModesEnabled?: boolean;
  }) => (
    <div
      data-testid="picker-stub"
      data-start-at-drive-root={String(props.startAtDriveRoot)}
      data-search-modes-enabled={String(props.searchModesEnabled === true)}
    >
      {[
        { id: "id-1", name: "Alpha" },
        { id: "id-2", name: "Beta" },
        { id: "id-3", name: "Gamma" },
        { id: "id-4", name: "Delta" },
        { id: "id-5", name: "Epsilon" },
      ].map((folder) => (
        <button
          key={folder.id}
          onClick={() => {
            if (props.onSelectFolderWithName) {
              props.onSelectFolderWithName(folder.id, folder.name);
            } else {
              props.onSelectFolder(folder.id);
            }
          }}
        >
          {`pick-${folder.id}`}
        </button>
      ))}
      {props.onCancel && (
        <button onClick={props.onCancel}>picker-cancel</button>
      )}
    </div>
  ),
}));

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

vi.mock("./SharedFolderDialog", () => ({
  SharedFolderDialog: (props: {
    onConfirm: (root: RootFolder) => void;
    onCancel: () => void;
  }) => (
    <div data-testid="shared-dialog-stub">
      <button
        type="button"
        onClick={() => {
          props.onConfirm({
            id: "shared-1",
            name: "Shared One",
            source: "shared",
            resourceKey: "rk-1",
            capabilities: { canDownload: true },
          });
        }}
      >
        shared-confirm
      </button>
      <button type="button" onClick={props.onCancel}>
        shared-cancel
      </button>
    </div>
  ),
}));

vi.mock("./TelegramChannelDialog", () => ({
  TelegramChannelDialog: (props: {
    onConfirm: (root: RootFolder) => void;
    onCancel: () => void;
  }) => (
    <div data-testid="telegram-dialog-stub">
      <button
        type="button"
        onClick={() => {
          props.onConfirm({
            id: "telegram--1001",
            name: "My Channel",
            source: "telegram",
            telegramPeerId: "-1001",
          });
        }}
      >
        telegram-confirm
      </button>
      <button type="button" onClick={props.onCancel}>
        telegram-cancel
      </button>
    </div>
  ),
}));

export const enText = en.folder_selection;
export const enSource = en.drive;

export const onCommit = vi.fn<(roots: RootFolder[]) => Promise<boolean>>();
export const onDone = vi.fn();
export const onCancel = vi.fn();

beforeEach(() => {
  onCommit.mockReset();
  onCommit.mockResolvedValue(true);
  onDone.mockReset();
  onCancel.mockReset();
  localStorage.clear();
  useAuthStore.setState({
    googleConnected: true,
    telegramConnected: false,
    activeAccountId: null,
  });
});

afterEach(() => {
  cleanup();
});

export function renderFlow(
  overrides: Partial<ComponentProps<typeof RootFolderSetupFlow>> = {},
) {
  return render(
    <RootFolderSetupFlow
      token="test-token"
      currentRoots={[]}
      onCommit={onCommit}
      onDone={onDone}
      {...overrides}
    />,
  );
}

export function slotButtons(): HTMLElement[] {
  return screen.queryAllByRole("button", { name: /^Folder \d+$/ });
}

export function slotButton(index: number): HTMLElement {
  return screen.getByRole("button", {
    name: enText.folder_slot.replace("{{index}}", String(index)),
  });
}

export function missingSlotButton(index: number): HTMLElement | null {
  return screen.queryByRole("button", {
    name: enText.folder_slot.replace("{{index}}", String(index)),
  });
}

export function sourceTypePicker(): HTMLElement | null {
  return screen.queryByTestId("source-type-picker");
}

export function sourceCard(source: "google" | "telegram" | "shared"): HTMLElement {
  return screen.getByTestId(`source-type-card-${source}`);
}

export function chooseGoogleType() {
  expect(sourceTypePicker()).toBeTruthy();
  fireEvent.click(sourceCard("google"));
}

export function pickIntoSlot(index: number, folderId: string) {
  fireEvent.click(slotButton(index));
  chooseGoogleType();
  expect(screen.getByTestId("picker-stub")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: `pick-${folderId}` }));
  expect(screen.queryByTestId("picker-stub")).toBeNull();
}

export function settingsButton(): HTMLElement {
  return screen.getByRole("button", { name: enText.edit_roots });
}

export function footerActionGroup(): HTMLElement {
  const group = settingsButton().nextElementSibling;
  expect(group).toBeTruthy();
  return group as HTMLElement;
}

export function enterEditMode() {
  fireEvent.click(settingsButton());
}

export function flowConfirmButton(): HTMLElement | null {
  return screen.queryByRole("button", { name: enText.confirm });
}

export function openConfirmDialog(): HTMLElement {
  const confirm = flowConfirmButton();
  expect(confirm).toBeTruthy();
  fireEvent.click(confirm as HTMLElement);
  return screen.getByRole("dialog", { name: enText.confirm_roots_title });
}

export function openSingleRootConfirmDialog(): HTMLElement {
  const confirm = flowConfirmButton();
  expect(confirm).toBeTruthy();
  fireEvent.click(confirm as HTMLElement);
  return screen.getByRole("dialog", { name: enText.confirm_root_title });
}

export function expectNoSetupControls() {
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText(enText.multi_root_question)).toBeNull();
  expect(
    screen.queryByRole("button", { name: enText.additional_roots }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: enText.use_single_root }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: enText.continue })).toBeNull();
}

export function multiRoots(total: number): RootFolder[] {
  return Array.from({ length: total }, (_, index) => ({
    id: `id-${String(index + 1)}`,
    name: `Root ${String(index + 1)}`,
  }));
}

export function removeButtons(): HTMLElement[] {
  return screen.queryAllByRole("button", { name: enText.remove_root });
}

export function changeButtons(): HTMLElement[] {
  return screen.queryAllByRole("button", { name: enText.change_root });
}

export function changeButton(): HTMLElement {
  const button = changeButtons()[0];
  expect(button).toBeTruthy();
  return button as HTMLElement;
}

export function addRootButton(): HTMLElement | null {
  return screen.queryByRole("button", { name: enText.add_root_folder });
}

export function removeDialog(): HTMLElement {
  return screen.getByRole("dialog", { name: enText.remove_root_title });
}

export function requestRemoveFromRow(index: number) {
  const button = removeButtons()[index];
  expect(button).toBeTruthy();
  fireEvent.click(button as HTMLElement);
  return removeDialog();
}

export function rowContainer(index: number): HTMLElement {
  const row = slotButton(index).closest<HTMLElement>(
    '[data-testid="root-slot-row"]',
  );
  expect(row).toBeTruthy();
  return row as HTMLElement;
}

export function removeDialogExists(): boolean {
  return (
    screen.queryByRole("dialog", { name: enText.remove_root_title }) !== null
  );
}
