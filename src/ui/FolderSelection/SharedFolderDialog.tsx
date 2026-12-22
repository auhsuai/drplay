import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Check, Folder, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  FOLDER_ERROR_I18N_KEYS,
  folderErrorCode,
  type FolderErrorCode,
} from "../../audioEditor/folderInput";
import {
  resolveFolderInput,
  type ResolvedFolder,
} from "../../audioEditor/folderResolver";
import { captureError } from "../../utils/errorLog";
import { useDisplayFilteredFolders } from "../../hooks/useDisplayFilteredItems";
import type { RootFolder } from "../../utils/rootFolders";
import {
  listSharedWithMeFolders,
  SharedWithMeError,
  type SharedWithMeErrorCode,
  type SharedWithMeFolder,
} from "../../utils/sharedWithMe";
import {
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "../components/folderDialogButtonStyles";
import { MODAL_BACKDROP_CLASS, ModalPortal } from "../components/ModalPortal";
import { FolderSearchInput } from "./FolderSearchInput";

const SHARED_DIALOG_SOURCE = "SharedFolderDialog";
const SHARED_LINK_VALIDATION_DEBOUNCE_MS = 500;
const TITLE_ID = "shared-folder-title";
const INPUT_CLASS =
  "w-full bg-gray-100 dark:bg-[#25262a] hover:bg-gray-200/70 dark:hover:bg-[#2c2d32] focus:bg-gray-200 dark:focus:bg-[#2c2d32] text-gray-900 dark:text-white text-sm rounded-xl px-4 py-3 outline-none transition-all duration-300 placeholder:text-gray-400 dark:placeholder:text-gray-500";
const PATH_ERROR_I18N_KEYS = {
  unauthenticated: FOLDER_ERROR_I18N_KEYS.unauthenticated,
  permission: FOLDER_ERROR_I18N_KEYS.permission,
  network: FOLDER_ERROR_I18N_KEYS.network,
  unknown: "folder_selection.folders_error",
} as const satisfies Record<SharedWithMeErrorCode, string>;

type DialogMode = "link" | "path";
type LinkStatus = "idle" | "checking" | "valid" | "error";
type PathStatus = "idle" | "loading" | "loaded" | "error";
type PathErrorKey = (typeof PATH_ERROR_I18N_KEYS)[SharedWithMeErrorCode];

export interface SharedFolderDialogProps {
  token: string;
  onConfirm: (root: RootFolder) => void;
  onCancel: () => void;
}

function logDialogFailure(operation: string, reason: string): void {
  void captureError({
    level: "warn",
    source: SHARED_DIALOG_SOURCE,
    message: `shared-folder-${operation}-failed: ${reason}`,
  });
}

function toSharedRoot(folder: SharedWithMeFolder | ResolvedFolder): RootFolder {
  const root: RootFolder = {
    id: folder.id,
    name: folder.name,
    source: "shared",
  };
  if (folder.resourceKey !== undefined) root.resourceKey = folder.resourceKey;
  if (folder.capabilities !== undefined) {
    root.capabilities = folder.capabilities;
  }
  return root;
}

export function SharedFolderDialog({
  token,
  onConfirm,
  onCancel,
}: SharedFolderDialogProps) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<DialogMode>("link");

  const [rawInput, setRawInput] = useState("");
  const [linkStatus, setLinkStatus] = useState<LinkStatus>("idle");
  const [linkErrorCode, setLinkErrorCode] = useState<FolderErrorCode | null>(
    null,
  );
  const [linkResolved, setLinkResolved] = useState<ResolvedFolder | null>(null);
  const rawInputRef = useRef("");
  const validateSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastValidatedRef = useRef<string | null>(null);

  const [pathStatus, setPathStatus] = useState<PathStatus>("idle");
  const [pathFolders, setPathFolders] = useState<SharedWithMeFolder[]>([]);
  const [pathErrorKey, setPathErrorKey] = useState<PathErrorKey | null>(null);
  const [selectedPathFolder, setSelectedPathFolder] =
    useState<SharedWithMeFolder | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pathAbortRef = useRef<AbortController | null>(null);

  const clearPendingTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const validate = useCallback(
    async (raw: string) => {
      if (!raw.trim()) return;
      lastValidatedRef.current = raw.trim();
      const seq = ++validateSeqRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setLinkStatus("checking");
      setLinkErrorCode(null);
      setLinkResolved(null);
      try {
        const result = await resolveFolderInput(raw, token, controller.signal);
        if (seq !== validateSeqRef.current || controller.signal.aborted) return;
        setLinkResolved(result);
        setLinkStatus("valid");
        setLinkErrorCode(null);
      } catch (err: unknown) {
        if (seq !== validateSeqRef.current || controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        const code = folderErrorCode(err);
        logDialogFailure("link-validate", code);
        setLinkStatus("error");
        setLinkErrorCode(code);
        setLinkResolved(null);
      }
    },
    [token],
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      validateSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (mode !== "path") return;
    const controller = new AbortController();
    pathAbortRef.current = controller;
    listSharedWithMeFolders(token, controller.signal)
      .then((folders) => {
        if (controller.signal.aborted) return;
        setPathFolders(folders);
        setPathStatus("loaded");
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        const key =
          err instanceof SharedWithMeError
            ? PATH_ERROR_I18N_KEYS[err.code]
            : PATH_ERROR_I18N_KEYS.unknown;
        logDialogFailure(
          "list",
          err instanceof SharedWithMeError ? err.code : "unexpected",
        );
        setPathErrorKey(key);
        setPathStatus("error");
      });
    return () => {
      controller.abort();
      if (pathAbortRef.current === controller) pathAbortRef.current = null;
    };
  }, [mode, token]);

  const handleCancel = useCallback(() => {
    clearPendingTimer();
    abortRef.current?.abort();
    abortRef.current = null;
    validateSeqRef.current += 1;
    pathAbortRef.current?.abort();
    pathAbortRef.current = null;
    onCancel();
  }, [clearPendingTimer, onCancel]);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      handleCancel();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [handleCancel]);

  const switchMode = (next: DialogMode) => {
    if (next === mode) return;
    if (mode === "link") {
      clearPendingTimer();
      abortRef.current?.abort();
      abortRef.current = null;
      validateSeqRef.current += 1;
      lastValidatedRef.current = null;
      setLinkStatus((prev) => (prev === "checking" ? "idle" : prev));
    }
    if (next === "path") {
      setPathStatus("loading");
      setPathErrorKey(null);
      setSelectedPathFolder(null);
    }
    setMode(next);
  };

  const handleInputChange = (next: string) => {
    rawInputRef.current = next;
    setRawInput(next);
    clearPendingTimer();
    abortRef.current?.abort();
    abortRef.current = null;
    validateSeqRef.current += 1;
    lastValidatedRef.current = null;
    setLinkResolved(null);
    setLinkErrorCode(null);
    if (!next.trim()) {
      setLinkStatus("idle");
      return;
    }
    setLinkStatus("checking");
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void validate(next);
    }, SHARED_LINK_VALIDATION_DEBOUNCE_MS);
  };

  const handleInputBlur = () => {
    clearPendingTimer();
    const current = rawInputRef.current;
    if (!current.trim()) return;
    if (lastValidatedRef.current !== current.trim() || linkStatus === "error") {
      void validate(current);
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    clearPendingTimer();
    const current = rawInputRef.current;
    if (current.trim()) void validate(current);
  };

  const selectedRoot =
    mode === "link"
      ? linkStatus === "valid" && linkResolved !== null
        ? toSharedRoot(linkResolved)
        : null
      : selectedPathFolder !== null
        ? toSharedRoot(selectedPathFolder)
        : null;
  const sharedPathItems = useMemo(
    () =>
      pathFolders.map((folder) => ({
        ...folder,
        sourceKind: "shared" as const,
      })),
    [pathFolders],
  );
  const displayFilteredFolders = useDisplayFilteredFolders(sharedPathItems, "");
  const trimmedQuery = searchQuery.trim().toLowerCase();
  const visiblePathFolders =
    trimmedQuery === ""
      ? displayFilteredFolders
      : displayFilteredFolders.filter((folder) =>
          folder.name.toLowerCase().includes(trimmedQuery),
        );
  const linkErrorText =
    linkStatus === "error" && linkErrorCode !== null
      ? t(FOLDER_ERROR_I18N_KEYS[linkErrorCode])
      : null;

  return (
    <ModalPortal>
      <div
        className={`${MODAL_BACKDROP_CLASS} px-4`}
        role="presentation"
        onClick={(event) => {
          if (event.target === event.currentTarget) handleCancel();
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={TITLE_ID}
          className="bg-white dark:bg-[#1a1b1e] rounded-2xl p-6 w-full max-w-md shadow-2xl flex flex-col gap-5 animate-in zoom-in-95 duration-200"
        >
          <div className="flex items-center justify-between">
            <h3
              id={TITLE_ID}
              className="text-lg font-bold text-gray-900 dark:text-white"
            >
              {t("shared_folder.title")}
            </h3>
            <button
              type="button"
              onClick={handleCancel}
              aria-label={t("common.close")}
              className="text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-pressed={mode === "link"}
              onClick={() => {
                switchMode("link");
              }}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                mode === "link"
                  ? "bg-brand-primary/10 text-brand-text"
                  : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-[#2a2b2f]"
              }`}
            >
              {t("shared_folder.mode_link")}
            </button>
            <button
              type="button"
              aria-pressed={mode === "path"}
              onClick={() => {
                switchMode("path");
              }}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                mode === "path"
                  ? "bg-brand-primary/10 text-brand-text"
                  : "text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-[#2a2b2f]"
              }`}
            >
              {t("shared_folder.mode_path")}
            </button>
          </div>

          {mode === "link" ? (
            <div className="flex flex-col gap-2">
              <div className="relative">
                <input
                  type="text"
                  value={rawInput}
                  onChange={(event) => {
                    handleInputChange(event.target.value);
                  }}
                  onBlur={handleInputBlur}
                  onKeyDown={handleInputKeyDown}
                  aria-label={t("shared_folder.link_placeholder")}
                  placeholder={t("shared_folder.link_placeholder")}
                  aria-invalid={linkStatus === "error"}
                  spellCheck={false}
                  className={`${INPUT_CLASS} pr-10`}
                />
                {linkStatus === "valid" && (
                  <span
                    role="img"
                    aria-label={t("shared_folder.link_valid")}
                    title={t("shared_folder.link_valid")}
                    data-testid="shared-link-valid"
                    className="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-emerald-400"
                  >
                    <Check className="w-4 h-4" aria-hidden="true" />
                  </span>
                )}
              </div>
              {linkStatus === "valid" && linkResolved !== null && (
                <p
                  data-testid="shared-link-resolved"
                  className="text-sm font-medium text-gray-700 dark:text-gray-300 truncate"
                >
                  {linkResolved.name}
                </p>
              )}
              {linkErrorText !== null && (
                <p
                  role="alert"
                  className="text-sm text-red-600 dark:text-red-400"
                >
                  {linkErrorText}
                </p>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2 min-h-24">
              {(pathStatus === "idle" || pathStatus === "loading") && (
                <p
                  role="status"
                  className="text-sm text-gray-500 dark:text-gray-400"
                >
                  {t("shared_folder.path_loading")}
                </p>
              )}
              {pathStatus === "error" && pathErrorKey !== null && (
                <p
                  role="alert"
                  className="text-sm text-red-600 dark:text-red-400"
                >
                  {t(pathErrorKey)}
                </p>
              )}
              {pathStatus === "loaded" && pathFolders.length === 0 && (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  {t("shared_folder.path_empty")}
                </p>
              )}
              {pathStatus === "loaded" && pathFolders.length > 0 && (
                <>
                  <FolderSearchInput
                    value={searchQuery}
                    onChange={setSearchQuery}
                    inputRef={searchInputRef}
                  />
                  {visiblePathFolders.length === 0 ? (
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                      {t("shared_folder.no_results")}
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2 max-h-64 overflow-y-auto">
                      {visiblePathFolders.map((folder) => {
                        const selected = selectedPathFolder?.id === folder.id;
                        return (
                          <button
                            key={folder.id}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => {
                              setSelectedPathFolder(folder);
                            }}
                            className={`flex items-center gap-3 p-3 rounded-xl text-left transition-colors ${
                              selected
                                ? "bg-brand-primary/10 text-brand-text"
                                : "bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] text-gray-800 dark:text-gray-200"
                            }`}
                          >
                            <Folder
                              className="w-5 h-5 shrink-0 text-amber-500"
                              fill="currentColor"
                              aria-hidden="true"
                            />
                            <span className="truncate text-sm font-medium">
                              {folder.name}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          <div className="flex items-center justify-end gap-3 mt-2">
            <button
              type="button"
              onClick={handleCancel}
              className={SECONDARY_BUTTON_CLASS}
            >
              {t("folder_selection.cancel")}
            </button>
            <button
              type="button"
              disabled={selectedRoot === null}
              onClick={() => {
                if (selectedRoot !== null) onConfirm(selectedRoot);
              }}
              className={PRIMARY_BUTTON_CLASS}
            >
              <Check className="w-4 h-4" />
              {t("folder_selection.confirm")}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
