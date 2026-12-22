// @vitest-environment jsdom
// UploadConflictDialog (Slice 5): the "Ask each time" prompt. One modal per
// active batch; per-file resolution, apply-to-all, Esc/X/backdrop = skip every
// remaining conflict in the active batch, and queued batches continue without
// closing the dialog.
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import en from "../../../../locales/en/translation.json";
import viCopy from "../../../../locales/vi/translation.json";
import {
  resetUploadConflictCoordinatorForTests,
  submitUploadConflictBatch,
  type UploadConflictChoice,
  type UploadConflictPromptItem,
} from "../../../../utils/uploadConflictCoordinator";
import { UploadConflictDialog } from "./UploadConflictDialog";

vi.mock("../../../../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));

const copyState = vi.hoisted((): { locale: "en" | "vi" } => ({ locale: "en" }));

// react-i18next has no initialized instance in the test env, so resolve keys
// against the real locale resources (en by default, switchable for vi checks).
vi.mock("react-i18next", async () => {
  const enLocale = (await import("../../../../locales/en/translation.json"))
    .default;
  const viLocale = (await import("../../../../locales/vi/translation.json"))
    .default;
  const locales = { en: enLocale, vi: viLocale };
  const lookup = (locale: unknown, key: string): unknown => {
    let acc: unknown = locale;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return acc;
  };
  const interpolate = (
    template: string,
    options?: Record<string, string | number>,
  ): string =>
    template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
      const value = options?.[name];
      return typeof value === "string" || typeof value === "number"
        ? String(value)
        : "";
    });
  return {
    useTranslation: () => ({
      t: (key: string, options?: Record<string, string | number>): string => {
        const locale = locales[copyState.locale];
        let value = lookup(locale, key);
        if (typeof options?.count === "number") {
          const pluralKey = `${key}_${options.count === 1 ? "one" : "other"}`;
          const plural = lookup(locale, pluralKey);
          if (typeof plural === "string") value = plural;
        }
        return typeof value === "string" ? interpolate(value, options) : key;
      },
    }),
  };
});

function item(
  uploadId: string,
  over: Partial<UploadConflictPromptItem> = {},
): UploadConflictPromptItem {
  return {
    uploadId,
    fileName: `${uploadId}.mp3`,
    existingName: `${uploadId}.mp3`,
    existingId: `drive-${uploadId}`,
    existingSize: 1024,
    identical: false,
    ...over,
  };
}

function submit(
  batchId: string,
  items: UploadConflictPromptItem[],
): Map<string, Promise<UploadConflictChoice>> {
  let decisions!: Map<string, Promise<UploadConflictChoice>>;
  act(() => {
    decisions = submitUploadConflictBatch(batchId, items);
  });
  return decisions;
}

function decision(
  decisions: Map<string, Promise<UploadConflictChoice>>,
  uploadId: string,
): Promise<UploadConflictChoice> {
  const promise = decisions.get(uploadId);
  if (promise === undefined) throw new Error(`missing promise ${uploadId}`);
  return promise;
}

let posted: string[] = [];

function postedChoices(
  decisions: Map<string, Promise<UploadConflictChoice>>,
): void {
  posted = [];
  for (const [uploadId, promise] of decisions) {
    void promise.then((choice) => {
      posted.push(`${uploadId}:${choice}`);
    });
  }
}

function applyAllChecked(): boolean {
  const checkbox = screen.getByRole("checkbox");
  return checkbox instanceof HTMLInputElement && checkbox.checked;
}

beforeEach(() => {
  copyState.locale = "en";
  posted = [];
});

afterEach(() => {
  cleanup();
  resetUploadConflictCoordinatorForTests();
});

describe("UploadConflictDialog — visibility", () => {
  it("renders nothing while the coordinator has no active batch", () => {
    render(<UploadConflictDialog />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders one modal with title, batch count, current file and Drive name", () => {
    render(<UploadConflictDialog />);
    submit("batch-1", [
      item("u1", { fileName: "song.mp3", existingName: "song.mp3" }),
      item("u2"),
    ]);

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    const title = document.getElementById(labelledBy ?? "");
    expect(title?.textContent).toBe(en.upload.conflict.title);

    const text = dialog.textContent ?? "";
    expect(text).toContain("2 file name conflicts in this batch");
    expect(text).toContain("2 files left to decide");
    expect(text).toContain("song.mp3");
    expect(text).toContain(en.upload.conflict.current_label);
    expect(text).toContain(en.upload.conflict.existing_label);
    // identical=false -> no identical badge.
    expect(text).not.toContain(en.upload.conflict.identical);
    // Only one modal for the whole batch, not one per item.
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("portals its full-window backdrop to document.body above transformed tab ancestors", () => {
    const { container } = render(
      <div
        data-testid="transformed-tab"
        style={{ transform: "translate3d(0, 0, 0)" }}
      >
        <UploadConflictDialog />
      </div>,
    );
    submit("batch-1", [item("u1")]);

    const dialog = screen.getByRole("dialog");
    const backdrop = dialog.parentElement as HTMLElement;
    expect(backdrop.parentElement).toBe(document.body);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    const tokens = backdrop.className.split(/\s+/);
    expect(tokens).toEqual(
      expect.arrayContaining(["fixed", "inset-0", "z-[9999]"]),
    );
    expect(tokens).not.toContain("pointer-events-none");
  });

  it("uses singular copy for a one-file batch and shows the identical badge only when identical", () => {
    render(<UploadConflictDialog />);
    submit("batch-1", [item("u1", { fileName: "same.mp3", identical: true })]);

    const text = screen.getByRole("dialog").textContent ?? "";
    expect(text).toContain("1 file name conflict in this batch");
    expect(text).toContain("1 file left to decide");
    expect(text).toContain(en.upload.conflict.identical);
  });

  it("renders the three actions with labels and descriptions", () => {
    render(<UploadConflictDialog />);
    submit("batch-1", [item("u1")]);

    for (const [key, testId] of [
      ["skip", "upload-conflict-skip"],
      ["replace", "upload-conflict-replace"],
      ["keep_both", "upload-conflict-keep-both"],
    ] as const) {
      const button = screen.getByTestId(testId);
      const label = en.upload.conflict[`${key}_label`];
      const desc = en.upload.conflict[`${key}_desc`];
      expect(button.getAttribute("aria-label")).toBe(label);
      expect(button.textContent).toContain(label);
      expect(button.textContent).toContain(desc);
      const describedBy = button.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
        desc,
      );
      expect(button.getAttribute("type")).toBe("button");
    }
  });

  it("renders the Vietnamese copy when the locale is vi", () => {
    copyState.locale = "vi";
    render(<UploadConflictDialog />);
    submit("batch-1", [item("u1", { identical: true })]);

    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain(viCopy.upload.conflict.title);
    expect(dialog.textContent).toContain(viCopy.upload.conflict.identical);
    expect(screen.getByText(viCopy.upload.conflict.apply_all)).toBeTruthy();
    expect(
      screen.getByTestId("upload-conflict-skip").getAttribute("aria-label"),
    ).toBe(viCopy.upload.conflict.skip_label);
    expect(
      screen.getByTestId("upload-conflict-replace").getAttribute("aria-label"),
    ).toBe(viCopy.upload.conflict.replace_label);
    expect(
      screen
        .getByTestId("upload-conflict-keep-both")
        .getAttribute("aria-label"),
    ).toBe(viCopy.upload.conflict.keep_both_label);
  });
});

describe("UploadConflictDialog — per-file resolution", () => {
  it("resolves only the current file when apply-all is unchecked, then advances and closes", async () => {
    render(<UploadConflictDialog />);
    const decisions = submit("batch-1", [item("u1"), item("u2")]);
    postedChoices(decisions);

    expect(applyAllChecked()).toBe(false);

    act(() => {
      fireEvent.click(screen.getByTestId("upload-conflict-replace"));
    });

    await expect(decision(decisions, "u1")).resolves.toBe("replace");
    // u2 is still pending and the dialog moved on to it without closing.
    let snapshot = { active: true as boolean };
    expect(screen.getByRole("dialog").textContent).toContain("u2.mp3");
    expect(screen.getByRole("dialog").textContent).toContain(
      "1 file left to decide",
    );
    expect(screen.getByRole("dialog").textContent).toContain(
      "2 file name conflicts in this batch",
    );

    act(() => {
      fireEvent.click(screen.getByTestId("upload-conflict-keep-both"));
    });

    await expect(decision(decisions, "u2")).resolves.toBe("keepBoth");
    snapshot = { active: screen.queryByRole("dialog") !== null };
    expect(snapshot.active).toBe(false);
    await Promise.resolve();
    expect(posted).toEqual(["u1:replace", "u2:keepBoth"]);
  });

  it("resolves skip for the current file only when apply-all is unchecked", async () => {
    render(<UploadConflictDialog />);
    const decisions = submit("batch-1", [item("u1"), item("u2")]);

    act(() => {
      fireEvent.click(screen.getByTestId("upload-conflict-skip"));
    });

    await expect(decision(decisions, "u1")).resolves.toBe("skip");
    expect(screen.getByRole("dialog").textContent).toContain("u2.mp3");
  });
});

describe("UploadConflictDialog — apply to all", () => {
  it("applies the chosen action to the current and every remaining conflict in the batch", async () => {
    render(<UploadConflictDialog />);
    const decisions = submit("batch-1", [item("u1"), item("u2"), item("u3")]);

    act(() => {
      fireEvent.click(screen.getByRole("checkbox"));
    });
    expect(applyAllChecked()).toBe(true);

    act(() => {
      fireEvent.click(screen.getByTestId("upload-conflict-keep-both"));
    });

    await expect(decision(decisions, "u1")).resolves.toBe("keepBoth");
    await expect(decision(decisions, "u2")).resolves.toBe("keepBoth");
    await expect(decision(decisions, "u3")).resolves.toBe("keepBoth");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("resets the apply-all checkbox for the next batch and keeps the dialog open", async () => {
    render(<UploadConflictDialog />);
    const first = submit("batch-1", [item("a1"), item("a2")]);
    const second = submit("batch-2", [item("b1"), item("b2")]);

    // Still the first batch; tick apply-all and resolve it.
    expect(screen.getByRole("dialog").textContent).toContain("a1.mp3");
    act(() => {
      fireEvent.click(screen.getByRole("checkbox"));
    });
    act(() => {
      fireEvent.click(screen.getByTestId("upload-conflict-replace"));
    });

    await expect(decision(first, "a1")).resolves.toBe("replace");
    await expect(decision(first, "a2")).resolves.toBe("replace");

    // Queued batch became active: same modal, new batch, checkbox default off.
    expect(screen.getByRole("dialog").textContent).toContain("b1.mp3");
    expect(applyAllChecked()).toBe(false);

    act(() => {
      fireEvent.click(screen.getByTestId("upload-conflict-skip"));
    });
    await expect(decision(second, "b1")).resolves.toBe("skip");
    // b2 was NOT resolved by the previous single-file click.
    expect(screen.getByRole("dialog").textContent).toContain("b2.mp3");

    act(() => {
      fireEvent.click(screen.getByTestId("upload-conflict-skip"));
    });
    await expect(decision(second, "b2")).resolves.toBe("skip");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("UploadConflictDialog — dismiss paths", () => {
  it("Escape skips every remaining conflict of the active batch and advances to the queued batch", async () => {
    render(<UploadConflictDialog />);
    const first = submit("batch-1", [item("a1"), item("a2")]);
    const second = submit("batch-2", [item("b1")]);

    fireEvent.keyDown(window, { key: "Escape" });

    await expect(decision(first, "a1")).resolves.toBe("skip");
    await expect(decision(first, "a2")).resolves.toBe("skip");
    // Queued batch is shown next, modal still open.
    expect(screen.getByRole("dialog").textContent).toContain("b1.mp3");

    fireEvent.keyDown(window, { key: "Escape" });
    await expect(decision(second, "b1")).resolves.toBe("skip");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the close button skips every remaining conflict", async () => {
    render(<UploadConflictDialog />);
    const decisions = submit("batch-1", [item("u1"), item("u2")]);

    const close = screen.getByRole("button", { name: en.common.close });
    fireEvent.click(close);

    await expect(decision(decisions, "u1")).resolves.toBe("skip");
    await expect(decision(decisions, "u2")).resolves.toBe("skip");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("backdrop click skips every remaining conflict, but a click inside does not", async () => {
    render(<UploadConflictDialog />);
    const decisions = submit("batch-1", [item("u1"), item("u2")]);

    const dialog = screen.getByRole("dialog");
    fireEvent.click(dialog);
    expect(screen.getByRole("dialog")).toBeTruthy();

    const backdrop = dialog.parentElement;
    if (backdrop === null) throw new Error("missing backdrop");
    fireEvent.click(backdrop);

    await expect(decision(decisions, "u1")).resolves.toBe("skip");
    await expect(decision(decisions, "u2")).resolves.toBe("skip");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("UploadConflictDialog — focus and aria", () => {
  function HostWithInvoker() {
    const buttonRef = useRef<HTMLButtonElement>(null);
    return (
      <div>
        <button ref={buttonRef} type="button">
          invoker
        </button>
        <UploadConflictDialog />
      </div>
    );
  }

  it("focuses Skip on open and restores focus to the invoker on close", () => {
    render(<HostWithInvoker />);
    const invoker = screen.getByRole("button", { name: "invoker" });
    invoker.focus();
    expect(document.activeElement).toBe(invoker);

    const decisions = submit("batch-1", [item("u1")]);
    const skip = screen.getByTestId("upload-conflict-skip");
    expect(document.activeElement).toBe(skip);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(invoker);
    void decisions;
  });
});
