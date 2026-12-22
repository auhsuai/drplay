// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOWNLOAD_FAB_STORAGE_KEY } from "./downloadFabPosition";
import {
  DEFAULT_UPLOAD_FAB_BEHAVIOR,
  DEFAULT_UPLOAD_FAB_CORNER,
  UPLOAD_FAB_BEHAVIORS,
  UPLOAD_FAB_BEHAVIOR_STORAGE_KEY,
  UPLOAD_FAB_DISMISSED_STORAGE_KEY,
  UPLOAD_FAB_MARGIN_PX,
  UPLOAD_FAB_SIZE_PX,
  UPLOAD_FAB_STORAGE_KEY,
  effectiveUploadFabCorner,
  loadUploadFabBehavior,
  loadUploadFabCorner,
  loadUploadFabDismissed,
  saveUploadFabBehavior,
  saveUploadFabCorner,
  saveUploadFabDismissed,
  snapUploadFabCorner,
  uploadFabCornerPosition,
  uploadPanelAnchor,
} from "./uploadFabPosition";

describe("upload FAB corner persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("uses its own storage key, separate from the download FAB position key", () => {
    expect(UPLOAD_FAB_STORAGE_KEY).toBe("drplay.uploadFab.corner");
    expect(UPLOAD_FAB_STORAGE_KEY).not.toBe(DOWNLOAD_FAB_STORAGE_KEY);
    expect(DEFAULT_UPLOAD_FAB_CORNER).toBe("bottom-left");
    expect(UPLOAD_FAB_SIZE_PX).toBe(48);
    expect(UPLOAD_FAB_MARGIN_PX).toBe(16);
  });

  it("defaults to bottom-left when nothing was saved", () => {
    expect(loadUploadFabCorner()).toBe("bottom-left");
  });

  it("round-trips both bottom corners through localStorage", () => {
    saveUploadFabCorner("bottom-right");
    expect(loadUploadFabCorner()).toBe("bottom-right");
    saveUploadFabCorner("bottom-left");
    expect(loadUploadFabCorner()).toBe("bottom-left");
  });

  it("falls back to bottom-left for invalid values or broken JSON", () => {
    localStorage.setItem(UPLOAD_FAB_STORAGE_KEY, "top-right");
    expect(loadUploadFabCorner()).toBe("bottom-left");
    localStorage.setItem(UPLOAD_FAB_STORAGE_KEY, "{not-json");
    expect(loadUploadFabCorner()).toBe("bottom-left");
    localStorage.setItem(UPLOAD_FAB_STORAGE_KEY, '{"corner":"bottom-right"}');
    expect(loadUploadFabCorner()).toBe("bottom-left");
  });

  it("never touches the download FAB key", () => {
    localStorage.setItem(
      DOWNLOAD_FAB_STORAGE_KEY,
      JSON.stringify({ x: 120, y: 300 }),
    );
    saveUploadFabCorner("bottom-right");
    expect(localStorage.getItem(UPLOAD_FAB_STORAGE_KEY)).toBe("bottom-right");
    expect(localStorage.getItem(DOWNLOAD_FAB_STORAGE_KEY)).toBe(
      JSON.stringify({ x: 120, y: 300 }),
    );
  });

  it("falls back to bottom-left when localStorage.getItem throws SecurityError", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Access denied", "SecurityError");
    });

    expect(loadUploadFabCorner()).toBe("bottom-left");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("uploadFabPosition"),
      expect.objectContaining({ key: UPLOAD_FAB_STORAGE_KEY }),
    );
  });

  it("does not throw when localStorage.setItem throws QuotaExceededError", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    expect(() => {
      saveUploadFabCorner("bottom-right");
    }).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("uploadFabPosition"),
      expect.objectContaining({ key: UPLOAD_FAB_STORAGE_KEY }),
    );
  });
});

describe("snapUploadFabCorner", () => {
  it("snaps to the nearest bottom corner using the button center", () => {
    // 800×600 container, 48px button, 16px margin: right x=736, bottom y=536.
    const left = snapUploadFabCorner({ x: 100, y: 200 }, 800, 600);
    expect(left).toEqual({
      corner: "bottom-left",
      position: { x: 16, y: 536 },
    });

    const right = snapUploadFabCorner({ x: 600, y: 100 }, 800, 600);
    expect(right).toEqual({
      corner: "bottom-right",
      position: { x: 736, y: 536 },
    });
  });

  it("always snaps to the bottom edge even when dropped near the top", () => {
    const snapped = snapUploadFabCorner({ x: 16, y: 16 }, 800, 600);
    expect(snapped.corner).toBe("bottom-left");
    expect(snapped.position.y).toBe(536);
  });

  it("clamps an out-of-bounds drop before choosing the corner", () => {
    const snapped = snapUploadFabCorner({ x: 5000, y: -500 }, 800, 600);
    expect(snapped).toEqual({
      corner: "bottom-right",
      position: { x: 736, y: 536 },
    });
  });

  it("breaks an exact horizontal tie toward bottom-left", () => {
    // Center at 400: x = 400 - 48 / 2 = 376.
    const snapped = snapUploadFabCorner({ x: 376, y: 300 }, 800, 600);
    expect(snapped.corner).toBe("bottom-left");
  });
});

describe("uploadFabCornerPosition", () => {
  it("anchors either bottom corner with the 16px inner margin", () => {
    expect(uploadFabCornerPosition("bottom-left", 800, 600)).toEqual({
      x: 16,
      y: 536,
    });
    expect(uploadFabCornerPosition("bottom-right", 800, 600)).toEqual({
      x: 736,
      y: 536,
    });
  });

  it("never leaves the content area on a tiny container", () => {
    expect(uploadFabCornerPosition("bottom-right", 40, 40)).toEqual({
      x: 16,
      y: 16,
    });
  });
});

describe("upload FAB dismissed persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("has its own storage key and defaults to visible", () => {
    expect(UPLOAD_FAB_DISMISSED_STORAGE_KEY).toBe("drplay.uploadFab.dismissed");
    expect(UPLOAD_FAB_DISMISSED_STORAGE_KEY).not.toBe(UPLOAD_FAB_STORAGE_KEY);
    expect(loadUploadFabDismissed()).toBe(false);
  });

  it("round-trips dismissed and visible through localStorage", () => {
    saveUploadFabDismissed(true);
    expect(loadUploadFabDismissed()).toBe(true);
    expect(localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY)).toBe("1");

    saveUploadFabDismissed(false);
    expect(loadUploadFabDismissed()).toBe(false);
    expect(localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY)).toBeNull();
  });

  it("falls back to visible for invalid values and storage errors", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY, "maybe");
    expect(loadUploadFabDismissed()).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("uploadFabPosition"),
      expect.objectContaining({ key: UPLOAD_FAB_DISMISSED_STORAGE_KEY }),
    );

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Access denied", "SecurityError");
    });
    expect(loadUploadFabDismissed()).toBe(false);
  });

  it("never throws when saving dismissed fails", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    expect(() => {
      saveUploadFabDismissed(true);
    }).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("uploadFabPosition"),
      expect.objectContaining({ key: UPLOAD_FAB_DISMISSED_STORAGE_KEY }),
    );
  });
});

describe("upload FAB behaviour persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("has its own storage key, the four behaviour modes and defaults to free drag", () => {
    expect(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY).toBe("drplay.uploadFab.behavior");
    expect(UPLOAD_FAB_BEHAVIORS).toEqual([
      "fixed-left",
      "fixed-right",
      "free",
      "hidden",
    ]);
    expect(DEFAULT_UPLOAD_FAB_BEHAVIOR).toBe("free");
    expect(loadUploadFabBehavior()).toBe("free");
  });

  it("round-trips all four behaviour modes through localStorage", () => {
    for (const behavior of UPLOAD_FAB_BEHAVIORS) {
      saveUploadFabBehavior(behavior);
      expect(loadUploadFabBehavior()).toBe(behavior);
      expect(localStorage.getItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY)).toBe(
        behavior,
      );
    }
  });

  it("falls back to free drag for invalid values and storage errors", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY, "floating-always");
    expect(loadUploadFabBehavior()).toBe("free");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("uploadFabPosition"),
      expect.objectContaining({ key: UPLOAD_FAB_BEHAVIOR_STORAGE_KEY }),
    );

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Access denied", "SecurityError");
    });
    expect(loadUploadFabBehavior()).toBe("free");
  });

  it("never throws when saving the behaviour fails", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    expect(() => {
      saveUploadFabBehavior("fixed-left");
    }).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("uploadFabPosition"),
      expect.objectContaining({ key: UPLOAD_FAB_BEHAVIOR_STORAGE_KEY }),
    );
  });

  it("maps fixed modes to their bottom corner and keeps the remembered corner for free/hidden", () => {
    expect(effectiveUploadFabCorner("fixed-left", "bottom-right")).toBe(
      "bottom-left",
    );
    expect(effectiveUploadFabCorner("fixed-right", "bottom-left")).toBe(
      "bottom-right",
    );
    expect(effectiveUploadFabCorner("free", "bottom-right")).toBe(
      "bottom-right",
    );
    expect(effectiveUploadFabCorner("hidden", "bottom-left")).toBe(
      "bottom-left",
    );
  });
});

describe("uploadPanelAnchor", () => {
  it("opens up and toward the centre: left corner anchors left, right corner anchors right", () => {
    expect(uploadPanelAnchor("bottom-left")).toEqual({
      horizontal: "left",
      vertical: "bottom",
    });
    expect(uploadPanelAnchor("bottom-right")).toEqual({
      horizontal: "right",
      vertical: "bottom",
    });
  });
});
