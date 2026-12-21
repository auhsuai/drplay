import { describe, expect, it } from "vitest";
import en from "../../locales/en/translation.json";
import viLocale from "../../locales/vi/translation.json";

describe("SharedFolderDialog search locale parity", () => {
  it("declares a short empty-result label in both en and vi, distinct from path_empty", () => {
    expect(en.shared_folder.no_results.trim().length).toBeGreaterThan(0);
    expect(viLocale.shared_folder.no_results.trim().length).toBeGreaterThan(0);
    expect(en.shared_folder.path_empty.trim().length).toBeGreaterThan(0);
    expect(viLocale.shared_folder.path_empty.trim().length).toBeGreaterThan(0);
    expect(viLocale.shared_folder.no_results).not.toBe(
      en.shared_folder.no_results,
    );
    expect(en.shared_folder.no_results).not.toBe(en.shared_folder.path_empty);
    expect(viLocale.shared_folder.no_results).not.toBe(
      viLocale.shared_folder.path_empty,
    );
  });
});
