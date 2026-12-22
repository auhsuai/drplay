import { useEffect, useRef, useState } from "react";
import { X, LoaderCircle, Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  clearAppCache,
  getCacheSizes,
  getFallbackEngineSize,
  removeFallbackEngine,
  CACHE_CATEGORY_LABELS,
  FALLBACK_ENGINE_ID,
  type CacheCategoryId,
} from "../../../utils/cache";
import { formatBytes } from "../../../utils/formatBytes";
import { showErrorToast, showSuccessToast } from "../../../utils/simpleToast";
import { captureError } from "../../../utils/errorLog";
import { SkeletonTransition } from "../../components/SkeletonTransition";
import {
  MODAL_BACKDROP_CLASS,
  ModalPortal,
} from "../../components/ModalPortal";

const CACHE_MANAGER_MODULE = "CacheManagerModal";

// Fixed row order — labels come from CACHE_CATEGORY_LABELS (single source).
const CATEGORY_IDS: CacheCategoryId[] = [
  "metadata",
  "files",
  "covers",
  "prefetch",
];

const ALL_SELECTED: Set<CacheCategoryId> = new Set(CATEGORY_IDS);

function nullSizes(): Record<CacheCategoryId, number | null> {
  return { metadata: null, files: null, covers: null, prefetch: null };
}

// Localized label for the optional engine row. A literal key (never built from
// the id) so the extractor can see it and a typo cannot render a raw key.
const FALLBACK_LABEL_KEY = "cache.label.fallback_engine";

interface CacheManagerModalProps {
  open: boolean;
  onClose: () => void;
}

export function CacheManagerModal({ open, onClose }: CacheManagerModalProps) {
  const { t } = useTranslation();
  // Sizes are null until the fetch resolves; a null slot renders a spinner so
  // rows stay fixed and never jump while estimates are loading.
  const [sizes, setSizes] =
    useState<Record<CacheCategoryId, number | null>>(nullSizes);
  const [selected, setSelected] = useState<Set<CacheCategoryId>>(ALL_SELECTED);
  // undefined = still loading (row hidden: presence unknown), null = not
  // installed (row hidden), number = installed bytes (row shown, unchecked).
  const [fallbackSize, setFallbackSize] = useState<number | null | undefined>(
    undefined,
  );
  const [removeFallback, setRemoveFallback] = useState(false);
  const [clearing, setClearing] = useState(false);

  // Reset sizes/selection when the modal (re)opens — adjusted during render
  // (React "adjusting state during render" pattern) instead of inside the
  // fetch effect, so the re-fetch never synchronously calls setState in an
  // effect (react-hooks/set-state-in-effect).
  const [lastOpen, setLastOpen] = useState(open);
  if (lastOpen !== open) {
    setLastOpen(open);
    if (open) {
      setSizes(nullSizes());
      setSelected(ALL_SELECTED);
      setFallbackSize(undefined);
      // Deleting an installed binary is destructive and optional: unlike the
      // cache rows it is NEVER checked by default.
      setRemoveFallback(false);
    }
  }

  // Sizes are re-fetched on every open so the numbers never go stale after a
  // previous clear; every category defaults to checked unless the user opts
  // out (clear-all is the primary use case). The fallback engine is read in
  // parallel because it is an independent (and usually absent) install.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    Promise.all([getCacheSizes(), getFallbackEngineSize()])
      .then(([results, engineBytes]) => {
        if (cancelled) return;
        setSizes({
          metadata: results.find((r) => r.id === "metadata")?.bytes ?? 0,
          files: results.find((r) => r.id === "files")?.bytes ?? 0,
          covers: results.find((r) => r.id === "covers")?.bytes ?? 0,
          prefetch: results.find((r) => r.id === "prefetch")?.bytes ?? 0,
        });
        setFallbackSize(engineBytes);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        // Per-category estimators already swallow their own failures, but a
        // hard rejection here still degrades to zeroed sizes (Clear stays
        // usable) instead of an unhandled promise rejection. getFallbackEngineSize
        // never rejects, so this only covers the cache-size read.
        void captureError({
          level: "error",
          source: CACHE_MANAGER_MODULE,
          message: `load-cache-sizes-failed: ${e instanceof Error ? e.message : String(e)}`,
        });
        setSizes({ metadata: 0, files: 0, covers: 0, prefetch: 0 });
        setFallbackSize(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      // Escape must not close mid-clear (same guard as the overlay click).
      if (e.key === "Escape" && !clearing) onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose, clearing]);

  // APG dialog-modal focus return: remember the invoker (the Settings button)
  // while open, restore it on close/unmount. Skips body/html and detached
  // nodes (invoker gone → leave focus alone).
  useEffect(() => {
    if (!open) return;
    const invoker =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    return () => {
      if (
        invoker &&
        invoker !== document.body &&
        invoker !== document.documentElement &&
        invoker.isConnected
      ) {
        invoker.focus();
      }
    };
  }, [open]);

  // APG dialog-modal: initial focus moves to the least destructive control
  // (Cancel, never Clear). Declared AFTER the invoker snapshot effect so the
  // snapshot still sees the real invoker instead of the Cancel button.
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) cancelRef.current?.focus();
  }, [open]);

  if (!open) return null;

  const toggleCategory = (id: CacheCategoryId) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleClear = async () => {
    // The engine row adds a second kind of destructive work, so "nothing
    // selected" must consider both groups.
    if ((selected.size === 0 && !removeFallback) || clearing) return;
    setClearing(true);
    try {
      const failures: string[] = [];

      // Both groups run even if the other fails: the user asked to remove
      // everything that was checked, and a cache category error must not leave
      // the engine behind (nor the reverse). clearAppCache already aggregates
      // its own per-category failures; the engine result is appended to the
      // same aggregate before the single error toast.
      if (selected.size > 0) {
        try {
          await clearAppCache([...selected]);
        } catch (e: unknown) {
          failures.push(e instanceof Error ? e.message : String(e));
        }
      }
      if (removeFallback) {
        try {
          await removeFallbackEngine();
        } catch (e: unknown) {
          failures.push(e instanceof Error ? e.message : String(e));
        }
      }

      if (failures.length > 0) {
        // clearAppCache/removeFallbackEngine already log each failure via
        // captureError; here we only surface the aggregate message and keep the
        // modal open so the user can retry with a narrower selection.
        void captureError({
          level: "error",
          source: CACHE_MANAGER_MODULE,
          message: `clear-app-data-failed: ${failures.join(", ")}`,
        });
        showErrorToast(t("settings.clear_cache_error"));
        return;
      }

      showSuccessToast(t("settings.clear_cache_success"));
      onClose();
    } finally {
      setClearing(false);
    }
  };

  // Rendered through the shared body portal so the overlay escapes the
  // Settings tab's transformed panel and covers the whole window.
  return (
    <ModalPortal>
      <div
        data-testid="cache-manager-overlay"
        className={`${MODAL_BACKDROP_CLASS} px-4`}
        role="presentation"
        onClick={(e) => {
          // Only close when the backdrop itself (not the dialog) is clicked.
          if (e.target === e.currentTarget && !clearing) onClose();
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="cache-manager-title"
          data-testid="cache-manager-modal"
          className="bg-white dark:bg-[#202124] rounded-2xl p-6 w-full max-w-md shadow-2xl flex flex-col gap-5"
        >
          <div className="flex items-center justify-between">
            <h3
              id="cache-manager-title"
              className="text-lg font-bold text-gray-900 dark:text-white"
            >
              {t("settings.clear_cache")}
            </h3>
            <button
              onClick={onClose}
              disabled={clearing}
              aria-label={t("settings.close")}
              className="text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors disabled:opacity-50"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="flex flex-col">
            {CATEGORY_IDS.map((id) => (
              <div
                key={id}
                className="flex items-center justify-between gap-3 py-2.5 select-none"
              >
                {/* Only the checkbox and its text toggle the row: the label is
                  scoped to them, so the empty space and the size column are
                  inert. */}
                <label className="flex items-center gap-3 min-w-0 cursor-pointer">
                  <span className="relative inline-flex shrink-0">
                    <input
                      type="checkbox"
                      checked={selected.has(id)}
                      onChange={() => {
                        toggleCategory(id);
                      }}
                      className="peer appearance-none w-4 h-4 rounded border-2 border-gray-400 dark:border-gray-500 bg-white dark:bg-[#2a2b2f] checked:bg-brand-primary checked:border-brand-primary cursor-pointer transition-colors"
                    />
                    <Check
                      className="absolute inset-0 m-auto w-3 h-3 text-white opacity-0 peer-checked:opacity-100 pointer-events-none"
                      strokeWidth={3}
                    />
                  </span>
                  <span className="text-sm font-medium text-gray-800 dark:text-gray-200 truncate">
                    {t(`cache.label.${id}`, CACHE_CATEGORY_LABELS[id])}
                  </span>
                </label>
                <SkeletonTransition
                  loading={sizes[id] === null}
                  className="w-20 h-5 shrink-0 flex items-center justify-end"
                  skeletonClassName="h-full flex items-center justify-end"
                  data-testid="cache-size-transition"
                  skeleton={
                    // Skeleton bar sized to the size column (80px = w-20) inside
                    // a fixed h-5 slot (text-sm line height = 20px): the column
                    // keeps its exact width AND height in both states, so nothing
                    // visibly jumps when sizes load.
                    <span
                      data-testid="size-placeholder"
                      className="w-20 h-3.5 rounded bg-gray-200 dark:bg-[#2a2b2f] animate-pulse motion-reduce:animate-none"
                      role="status"
                      aria-label={t("loading")}
                    />
                  }
                >
                  {sizes[id] !== null ? (
                    <span className="w-20 text-sm leading-none text-right whitespace-nowrap text-gray-500 dark:text-gray-400">
                      {formatBytes(sizes[id])}
                    </span>
                  ) : null}
                </SkeletonTransition>
              </div>
            ))}

            {/* Optional mpv.exe fallback engine. Rendered ONLY when it is
              installed: on a machine without it there is nothing to remove, so
              the row would be a dead control. `undefined` while the status read
              is in flight keeps it hidden (no flash-then-disappear). It is
              unchecked by default — deleting an installed binary is opt-in,
              unlike the cache rows which default to checked. */}
            {typeof fallbackSize === "number" ? (
              <div
                key={FALLBACK_ENGINE_ID}
                className="flex items-center justify-between gap-3 py-2.5 select-none"
              >
                <label className="flex items-center gap-3 min-w-0 cursor-pointer">
                  <span className="relative inline-flex shrink-0">
                    <input
                      type="checkbox"
                      data-testid="fallback-engine-checkbox"
                      checked={removeFallback}
                      onChange={() => {
                        setRemoveFallback((prev) => !prev);
                      }}
                      className="peer appearance-none w-4 h-4 rounded border-2 border-gray-400 dark:border-gray-500 bg-white dark:bg-[#2a2b2f] checked:bg-brand-primary checked:border-brand-primary cursor-pointer transition-colors"
                    />
                    <Check
                      className="absolute inset-0 m-auto w-3 h-3 text-white opacity-0 peer-checked:opacity-100 pointer-events-none"
                      strokeWidth={3}
                    />
                  </span>
                  <span className="text-sm font-medium text-gray-800 dark:text-gray-200 truncate">
                    {t(FALLBACK_LABEL_KEY)}
                  </span>
                </label>
                <span className="w-20 h-5 shrink-0 flex items-center justify-end text-sm leading-none text-right whitespace-nowrap text-gray-500 dark:text-gray-400">
                  {formatBytes(fallbackSize)}
                </span>
              </div>
            ) : null}
          </div>

          <div className="flex items-center justify-end gap-3 mt-2">
            <button
              ref={cancelRef}
              onClick={onClose}
              disabled={clearing}
              className="px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors disabled:opacity-50"
            >
              {t("menu.cancel")}
            </button>
            <button
              onClick={() => {
                void handleClear();
              }}
              disabled={(selected.size === 0 && !removeFallback) || clearing}
              className="px-5 py-2.5 text-sm font-medium text-white bg-brand-primary hover:bg-brand-hover rounded-xl transition-all shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
            >
              {clearing && <LoaderCircle className="w-4 h-4 animate-spin" />}
              {t("settings.clear_cache_btn")}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
