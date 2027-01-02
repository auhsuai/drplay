// @vitest-environment jsdom
import {
  enText,
  enSource,
  onCommit,
  onCancel,
  renderFlow,
  slotButton,
  sourceTypePicker,
  sourceCard,
  pickIntoSlot,
  enterEditMode,
  flowConfirmButton,
  openConfirmDialog,
  changeButton,
  addRootButton,
} from "./testUtils";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useAuthStore } from "../../store/authStore";

describe("RootFolderSetupFlow merged mode screen", () => {
  it("(25) the type picker shows all three sources in order on add and edit/change; cancel keeps the draft", () => {
    renderFlow({ currentRoots: [{ id: "root-a", name: "Root A" }], onCancel });
    enterEditMode();

    fireEvent.click(addRootButton() as HTMLElement);
    expect(sourceTypePicker()).toBeTruthy();
    expect(
      Array.from(sourceTypePicker()?.querySelectorAll("[data-testid]") ?? [])
        .map((node) => node.getAttribute("data-testid"))
        .filter((id) => id?.startsWith("source-type-card-")),
    ).toEqual([
      "source-type-card-google",
      "source-type-card-telegram",
      "source-type-card-shared",
    ]);
    expect(sourceCard("google").textContent).toContain(enSource.source_google);
    expect(sourceCard("telegram").textContent).toContain(
      enSource.source_telegram,
    );
    expect(sourceCard("shared").textContent).toContain(enSource.source_shared);

    fireEvent.click(screen.getByRole("button", { name: enText.cancel }));
    expect(sourceTypePicker()).toBeNull();
    expect(screen.getByText("Root A")).toBeTruthy();
    expect(flowConfirmButton()).toBeEnabled();

    fireEvent.click(changeButton());
    expect(sourceTypePicker()).toBeTruthy();
    expect(sourceCard("google")).toBeTruthy();
    expect(sourceCard("telegram")).toBeTruthy();
    expect(sourceCard("shared")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: enText.cancel }));
    expect(sourceTypePicker()).toBeNull();
    expect(screen.getByText("Root A")).toBeTruthy();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(26) unavailable sources are dimmed, labelled, keep song-card hover lift and ignore clicks/keys", () => {
    useAuthStore.setState({ googleConnected: false, telegramConnected: false });
    renderFlow({ currentRoots: [{ id: "root-a", name: "Root A" }], onCancel });
    enterEditMode();
    fireEvent.click(addRootButton() as HTMLElement);

    for (const source of ["google", "telegram", "shared"] as const) {
      const card = sourceCard(source);
      const inner = card.firstElementChild as HTMLElement;
      expect(card.getAttribute("aria-disabled")).toBe("true");
      expect(card.className).toContain("cursor-not-allowed");
      expect(card.className).not.toMatch(
        /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
      );
      expect(inner.className).toContain("opacity-50");
      expect(inner.className).toContain("transition-all");
      expect(inner.className).toContain("duration-300");
      expect(inner.className).toContain("hover:shadow-md");
      expect(inner.className).toContain("group-hover:-translate-y-1");
      expect(inner.className).toContain("active:scale-[0.98]");
      expect(card.parentElement?.className).toContain("group");
      expect(card.textContent).toContain(enSource.service_unavailable);
    }

    fireEvent.click(sourceCard("google"));
    fireEvent.click(sourceCard("shared"));
    fireEvent.click(sourceCard("telegram"));
    fireEvent.keyDown(sourceCard("google"), { key: "Enter" });
    expect(sourceTypePicker()).toBeTruthy();
    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(screen.queryByTestId("shared-dialog-stub")).toBeNull();
    expect(screen.queryByTestId("telegram-dialog-stub")).toBeNull();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(27) available sources have no unavailable text; Telegram card opens the dialog", () => {
    useAuthStore.setState({ googleConnected: true, telegramConnected: true });
    renderFlow({ currentRoots: [{ id: "root-a", name: "Root A" }], onCancel });
    enterEditMode();
    fireEvent.click(addRootButton() as HTMLElement);

    for (const source of ["google", "telegram", "shared"] as const) {
      const card = sourceCard(source);
      const inner = card.firstElementChild as HTMLElement;
      expect(card.getAttribute("aria-disabled")).toBeNull();
      expect(card.className).not.toContain("cursor-not-allowed");
      expect(card.className).not.toMatch(
        /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
      );
      expect(inner.className).not.toContain("opacity-50");
      expect(inner.className).toContain("transition-all");
      expect(inner.className).toContain("duration-300");
      expect(inner.className).toContain("hover:shadow-md");
      expect(inner.className).toContain("group-hover:-translate-y-1");
      expect(inner.className).toContain("active:scale-[0.98]");
      expect(card.parentElement?.className).toContain("group");
      expect(card.textContent).not.toContain(enSource.service_unavailable);
    }

    fireEvent.click(sourceCard("telegram"));
    expect(sourceTypePicker()).toBeTruthy();
    expect(screen.getByTestId("telegram-dialog-stub")).toBeTruthy();
    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(screen.queryByTestId("shared-dialog-stub")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sourceTypePicker()).toBeTruthy();
    expect(screen.getByTestId("telegram-dialog-stub")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "telegram-cancel" }));
    expect(screen.queryByTestId("telegram-dialog-stub")).toBeNull();
    expect(sourceTypePicker()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: enText.cancel }));
    expect(screen.getByText("Root A")).toBeTruthy();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(28) shared card opens the shared dialog; confirmed root stages fields and commits them", async () => {
    renderFlow({ currentRoots: [{ id: "root-a", name: "Root A" }], onCancel });
    enterEditMode();
    fireEvent.click(addRootButton() as HTMLElement);
    fireEvent.click(sourceCard("shared"));

    expect(screen.getByTestId("shared-dialog-stub")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "shared-confirm" }));

    expect(screen.queryByTestId("shared-dialog-stub")).toBeNull();
    expect(sourceTypePicker()).toBeNull();
    expect(screen.getByText("Shared One")).toBeTruthy();
    const dialog = openConfirmDialog();
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([
      { id: "root-a", name: "Root A" },
      {
        id: "shared-1",
        name: "Shared One",
        source: "shared",
        resourceKey: "rk-1",
        capabilities: { canDownload: true },
      },
    ]);
  });

  it("(29) shared cancel returns to the type picker; duplicate shared id shows the duplicate alert", () => {
    renderFlow({
      currentRoots: [{ id: "shared-1", name: "Existing Shared" }],
      onCancel,
    });
    enterEditMode();
    fireEvent.click(addRootButton() as HTMLElement);
    fireEvent.click(sourceCard("shared"));
    fireEvent.click(screen.getByRole("button", { name: "shared-cancel" }));

    expect(screen.queryByTestId("shared-dialog-stub")).toBeNull();
    expect(sourceTypePicker()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: enText.cancel }));
    expect(screen.getByText("Existing Shared")).toBeTruthy();

    fireEvent.click(addRootButton() as HTMLElement);
    fireEvent.click(sourceCard("shared"));
    fireEvent.click(screen.getByRole("button", { name: "shared-confirm" }));
    expect(screen.getByRole("alert").textContent).toBe(enText.roots_duplicate);
    expect(flowConfirmButton()).toBeDisabled();
  });

  it("(30) telegram card opens the telegram dialog; confirmed root stages fields and commits them", async () => {
    useAuthStore.setState({ googleConnected: true, telegramConnected: true });
    renderFlow({ currentRoots: [{ id: "root-a", name: "Root A" }], onCancel });
    enterEditMode();
    fireEvent.click(addRootButton() as HTMLElement);
    fireEvent.click(sourceCard("telegram"));

    expect(screen.getByTestId("telegram-dialog-stub")).toBeTruthy();
    expect(sourceTypePicker()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "telegram-confirm" }));

    expect(screen.queryByTestId("telegram-dialog-stub")).toBeNull();
    expect(sourceTypePicker()).toBeNull();
    expect(screen.getByText("My Channel")).toBeTruthy();
    const dialog = openConfirmDialog();
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([
      { id: "root-a", name: "Root A" },
      {
        id: "telegram--1001",
        name: "My Channel",
        source: "telegram",
        telegramPeerId: "-1001",
      },
    ]);
  });

  it("(31) telegram cancel returns to the type picker; duplicate telegram id shows the duplicate alert", () => {
    useAuthStore.setState({ googleConnected: true, telegramConnected: true });
    renderFlow({
      currentRoots: [{ id: "telegram--1001", name: "Existing Channel" }],
      onCancel,
    });
    enterEditMode();
    fireEvent.click(addRootButton() as HTMLElement);
    fireEvent.click(sourceCard("telegram"));
    fireEvent.click(screen.getByRole("button", { name: "telegram-cancel" }));

    expect(screen.queryByTestId("telegram-dialog-stub")).toBeNull();
    expect(sourceTypePicker()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: enText.cancel }));
    expect(screen.getByText("Existing Channel")).toBeTruthy();

    fireEvent.click(addRootButton() as HTMLElement);
    fireEvent.click(sourceCard("telegram"));
    fireEvent.click(screen.getByRole("button", { name: "telegram-confirm" }));
    expect(screen.getByRole("alert").textContent).toBe(enText.roots_duplicate);
    expect(flowConfirmButton()).toBeDisabled();
  });

  it("(32) Telegram-only (no Google token) enables only Telegram; Google and Shared stay disabled", () => {
    useAuthStore.setState({
      googleConnected: false,
      telegramConnected: true,
      activeAccountId: "telegram:42",
    });
    renderFlow({
      token: "",
      currentRoots: [{ id: "root-a", name: "Root A" }],
      onCancel,
    });
    enterEditMode();
    fireEvent.click(addRootButton() as HTMLElement);

    expect(sourceCard("telegram").getAttribute("aria-disabled")).toBeNull();
    for (const disabled of ["google", "shared"] as const) {
      const card = sourceCard(disabled);
      expect(card.getAttribute("aria-disabled")).toBe("true");
      expect(card.textContent).toContain(enSource.service_unavailable);
    }

    fireEvent.click(sourceCard("google"));
    expect(sourceTypePicker()).toBeTruthy();
    expect(screen.queryByTestId("picker-stub")).toBeNull();
    fireEvent.click(sourceCard("telegram"));
    expect(screen.getByTestId("telegram-dialog-stub")).toBeTruthy();
  });

  it("(33) active Telegram with Google connected keeps Telegram available but disables Google and Shared", () => {
    useAuthStore.setState({
      googleConnected: true,
      telegramConnected: true,
      activeAccountId: "telegram:42",
    });
    renderFlow({
      token: "tok",
      currentRoots: [{ id: "root-a", name: "Root A" }],
      onCancel,
    });
    enterEditMode();
    fireEvent.click(addRootButton() as HTMLElement);

    expect(sourceCard("telegram").getAttribute("aria-disabled")).toBeNull();
    for (const disabled of ["google", "shared"] as const) {
      const card = sourceCard(disabled);
      expect(card.getAttribute("aria-disabled")).toBe("true");
      expect(card.textContent).toContain(enSource.service_unavailable);
    }

    fireEvent.click(sourceCard("shared"));
    expect(screen.queryByTestId("shared-dialog-stub")).toBeNull();
    expect(sourceTypePicker()).toBeTruthy();
  });

  it("(33b) active Telegram changes the folder through the Telegram channel dialog and commits the Telegram root", async () => {
    useAuthStore.setState({
      googleConnected: true,
      telegramConnected: true,
      activeAccountId: "telegram:42",
    });
    renderFlow({
      token: "tok",
      currentRoots: [
        {
          id: "telegram--1001",
          name: "Existing Channel",
          source: "telegram",
          telegramPeerId: "-1001",
        },
      ],
      onCancel,
    });
    enterEditMode();

    fireEvent.click(slotButton(1));
    expect(sourceCard("google").getAttribute("aria-disabled")).toBe("true");
    expect(sourceCard("shared").getAttribute("aria-disabled")).toBe("true");
    expect(sourceCard("telegram").getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(sourceCard("telegram"));
    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(screen.getByTestId("telegram-dialog-stub")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "telegram-confirm" }));
    expect(screen.getByText("My Channel")).toBeTruthy();
    fireEvent.click(flowConfirmButton() as HTMLElement);
    const dialog = screen.getByRole("dialog", {
      name: enText.confirm_root_title,
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([
      {
        id: "telegram--1001",
        name: "My Channel",
        source: "telegram",
        telegramPeerId: "-1001",
      },
    ]);
  });

  it("(33c) active Google changes the folder through the Drive picker and commits the Drive root", async () => {
    useAuthStore.setState({
      googleConnected: true,
      telegramConnected: true,
      activeAccountId: "g@example.com",
    });
    renderFlow({
      token: "tok",
      currentRoots: [
        { id: "google-root-1", name: "Drive Root", source: "google" },
      ],
      onCancel,
    });
    enterEditMode();

    fireEvent.click(slotButton(1));
    expect(sourceCard("google").getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(sourceCard("google"));
    expect(screen.getByTestId("picker-stub")).toBeTruthy();
    expect(screen.queryByTestId("telegram-dialog-stub")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "pick-id-2" }));
    expect(screen.getByText("Beta")).toBeTruthy();
    fireEvent.click(flowConfirmButton() as HTMLElement);
    const dialog = screen.getByRole("dialog", {
      name: enText.confirm_root_title,
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([{ id: "id-2", name: "Beta" }]);
  });

  it("(34) Telegram card stays disabled when Telegram is not connected", () => {
    useAuthStore.setState({
      googleConnected: true,
      telegramConnected: false,
      activeAccountId: null,
    });
    renderFlow({
      currentRoots: [{ id: "root-a", name: "Root A" }],
      onCancel,
    });
    enterEditMode();
    fireEvent.click(addRootButton() as HTMLElement);

    expect(sourceCard("telegram").getAttribute("aria-disabled")).toBe("true");
    expect(sourceCard("telegram").textContent).toContain(
      enSource.service_unavailable,
    );
    expect(sourceCard("google").getAttribute("aria-disabled")).toBeNull();
    expect(sourceCard("shared").getAttribute("aria-disabled")).toBeNull();

    fireEvent.click(sourceCard("telegram"));
    expect(screen.queryByTestId("telegram-dialog-stub")).toBeNull();
    expect(sourceTypePicker()).toBeTruthy();
  });

  it("(35) each root row shows its source icon in view mode, defaulting legacy roots to Google", () => {
    renderFlow({
      currentRoots: [
        { id: "legacy-1", name: "Legacy Root" },
        { id: "google-1", name: "Google Root", source: "google" },
        { id: "telegram-1", name: "Telegram Root", source: "telegram" },
        { id: "shared-1", name: "Shared Root", source: "shared" },
      ],
      onCancel,
    });

    const rows = screen.getAllByTestId("root-slot-row");
    expect(rows).toHaveLength(4);
    const expected = [
      { name: "Legacy Root", source: "google" },
      { name: "Google Root", source: "google" },
      { name: "Telegram Root", source: "telegram" },
      { name: "Shared Root", source: "shared" },
    ];
    rows.forEach((row, index) => {
      const expectedRow = expected[index] as { name: string; source: string };
      expect(within(row).getByText(expectedRow.name)).toBeTruthy();
      const icons = row.querySelectorAll("[data-source]");
      expect(icons).toHaveLength(1);
      const icon = icons[0] as Element;
      expect(icon.getAttribute("data-source")).toBe(expectedRow.source);
      expect(icon.getAttribute("aria-hidden")).toBe("true");
    });
  });

  it("(36) edit mode shows the source icon for staged roots and keeps the folder icon on the empty placeholder", () => {
    useAuthStore.setState({ googleConnected: true, telegramConnected: true });
    renderFlow({ onCancel });

    const placeholder = screen.getByTestId("root-slot-row");
    expect(placeholder.querySelector("[data-source]")).toBeNull();
    expect(placeholder.querySelector(".lucide-folder")).not.toBeNull();

    pickIntoSlot(1, "id-1");
    const googleRow = screen.getAllByTestId("root-slot-row")[0] as HTMLElement;
    expect(googleRow.querySelectorAll("[data-source]")).toHaveLength(1);
    expect(googleRow.querySelector('[data-source="google"]')).not.toBeNull();
    expect(googleRow.querySelector(".lucide-folder")).toBeNull();

    fireEvent.click(addRootButton() as HTMLElement);
    fireEvent.click(sourceCard("shared"));
    fireEvent.click(screen.getByRole("button", { name: "shared-confirm" }));
    const sharedRow = screen.getAllByTestId("root-slot-row")[1] as HTMLElement;
    expect(within(sharedRow).getByText("Shared One")).toBeTruthy();
    expect(sharedRow.querySelector('[data-source="shared"]')).not.toBeNull();

    fireEvent.click(addRootButton() as HTMLElement);
    fireEvent.click(sourceCard("telegram"));
    fireEvent.click(screen.getByRole("button", { name: "telegram-confirm" }));
    const telegramRow = screen.getAllByTestId(
      "root-slot-row",
    )[2] as HTMLElement;
    expect(within(telegramRow).getByText("My Channel")).toBeTruthy();
    expect(
      telegramRow.querySelector('[data-source="telegram"]'),
    ).not.toBeNull();
  });
});
