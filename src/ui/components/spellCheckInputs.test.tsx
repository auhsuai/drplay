// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { FolderSearchInput } from "../FolderSelection/FolderSearchInput";
import { QueueSearchInput } from "../PlayerBar/QueueSearchInput";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
});

describe("app-wide spellcheck-off on search inputs", () => {
  it("disables spellcheck on FolderSearchInput", () => {
    render(
      <FolderSearchInput
        value=""
        onChange={vi.fn()}
        inputRef={{ current: null }}
      />,
    );
    expect(screen.getByRole("textbox").getAttribute("spellcheck")).toBe(
      "false",
    );
  });

  it("disables spellcheck on QueueSearchInput", () => {
    render(<QueueSearchInput value="" onChange={vi.fn()} />);
    expect(screen.getByRole("textbox").getAttribute("spellcheck")).toBe(
      "false",
    );
  });
});
