import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Clock,
  FastForward,
  FolderTree,
  Gauge,
  Keyboard,
  ListMusic,
  Music,
  PictureInPicture2,
  Play,
  Video,
  Volume2,
  type LucideIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { PRIMARY_BUTTON_CLASS } from "../../components/folderDialogButtonStyles";
import { useClickOutside } from "../../../hooks/useClickOutside";
import { captureError } from "../../../utils/errorLog";
import { showErrorToast, showSuccessToast } from "../../../utils/simpleToast";
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_DESCRIPTION_CLASS,
  SETTINGS_ROW_CLASS,
} from "./SettingsGroupHeader";
import {
  commitOverrides,
  getOverrides,
  subscribeOverrides,
} from "../../../player/commands/shortcuts/activeOverrides";
import { bindingFromEvent } from "../../../player/commands/shortcuts/binding";
import {
  addBinding,
  removeBinding,
  resetAll,
  setBinding,
  type ShortcutChange,
  type ShortcutRejection,
} from "../../../player/commands/shortcuts/override";
import type { ReservedReason } from "../../../player/commands/shortcuts/reserved";
import type { PlayerCommandId } from "../../../player/commands/ids";
import { commandById } from "../../../player/commands/registry";
import {
  SHORTCUT_GROUP_COMMAND_IDS,
  SHORTCUT_GROUP_KEYS,
  type ShortcutGroupKey,
} from "./shortcutGroups";
import { ShortcutRow } from "./ShortcutRow";

export {
  SHORTCUT_GROUP_KEYS,
  SHORTCUT_GROUP_COMMAND_IDS,
} from "./shortcutGroups";
export type { ShortcutGroupKey } from "./shortcutGroups";

/**
 * The Settings section for user-rebindable chords.
 *
 * WHY the recorder still lives here: this module reads the override store,
 * renders the command table and owns the recording state, while
 * `SettingsTab.tsx` is already the app's largest UI module. The static pieces
 * live next door (`shortcutGroups.ts` holds the group table, `ShortcutRow.tsx`
 * renders one command row), but the recorder stays in this file so the slot
 * rules keep exactly one consumer. Splitting it out would create a second place
 * that knows them, which is the drift this feature must avoid. The rules
 * themselves stay in `override.ts`; these files only render their verdict.
 */

const SOURCE = "Settings/ShortcutsSection";

/**
 * A chord cell that never resolves is almost always a user who walked away
 * mid-recording; 5s is long enough to type Ctrl+Alt+Shift+X and short enough
 * that a forgotten recorder does not swallow the next stray keypress.
 */
const INACTIVITY_CANCEL_MS = 5000;

/**
 * Trailing icon geometry, shared by the chevrons AND the icon buttons so the
 * whole right column shares ONE 24px box:
 * - icon buttons: 16px glyph + `p-1` (4px each side) = 24px
 * - chevrons:     20px glyph + `p-0.5` (2px each side) = 24px
 *
 * Same box, so both optical centres sit 12px from the right edge. Earlier the
 * chevron was a bare 20px glyph while the buttons were 24px: the right EDGES
 * matched but the centres sat 2px apart, which read as a misaligned column.
 * Shrinking the chevron to 16px "fixed" the column by making the control
 * visibly smaller - wrong trade, so the glyph keeps its size and only the box
 * is equalised.
 */
const CHEVRON_ICON_SIZE_CLASS = "w-5 h-5";
const CHEVRON_BOX_CLASS = "p-0.5";

/** Group icons: existing lucide components, one per group heading tile. */
const GROUP_ICONS: Readonly<Record<ShortcutGroupKey, LucideIcon>> = {
  transport: Play,
  seek: FastForward,
  tracks: Music,
  volume: Volume2,
  speed: Gauge,
  delay: Clock,
  video: Video,
  queue: ListMusic,
  pip: PictureInPicture2,
  library: FolderTree,
};

/**
 * Literal locale keys for the reserved chords. `reserved.ts` builds its
 * `reasonKey` from the reason slug at runtime, so this map is the typed,
 * extractor-visible twin; it is used as the FALLBACK text for the toast while
 * `reasonKey` stays authoritative. A new `ReservedReason` fails to compile
 * here until it has copy — the same guard `FallbackEngineSection` uses.
 */
const RESERVED_REASON_KEYS: Readonly<Record<ReservedReason, string>> = {
  "app-reload": "shortcuts.reserved.app_reload",
  devtools: "shortcuts.reserved.devtools",
  "view-source": "shortcuts.reserved.view_source",
  "overlay-close": "shortcuts.reserved.overlay_close",
  "focus-traversal": "shortcuts.reserved.focus_traversal",
  "search-focus": "shortcuts.reserved.search_focus",
  "search-scope": "shortcuts.reserved.search_scope",
  "navigate-back": "shortcuts.reserved.navigate_back",
  "select-all": "shortcuts.reserved.select_all",
  "debug-panel": "shortcuts.reserved.debug_panel",
};

/**
 * Which chord cell is being recorded. `add` is the `＋` target: it has no slot
 * yet, so accepting a chord must APPEND (`addBinding`) instead of replacing
 * (`setBinding`).
 */
export interface Recording {
  commandId: PlayerCommandId;
  mode: "set" | "add";
  /** Index of the slot being replaced; equals the current length for `add`. */
  slotIndex: number;
}

function assertNever(value: never): void {
  // A rejection kind that reaches here has no user-facing copy. It cannot
  // happen with a complete switch, so if it ever does the log is the only
  // artefact that outlives it — never a silent no-op.
  void captureError({
    level: "warn",
    source: SOURCE,
    message: `unhandled-rejection-kind: ${JSON.stringify(value)}`,
  });
}

/**
 * Every rejection kind maps to shipped copy. `reserved` reuses the store's own
 * `reasonKey`; `conflict` names the command that already owns the chord.
 */
function rejectionMessage(rejection: ShortcutRejection, t: TFunction): string {
  switch (rejection.kind) {
    case "reserved":
      return t(rejection.reasonKey, {
        defaultValue: RESERVED_REASON_KEYS[rejection.reason],
      });
    case "conflict":
      return t("shortcuts.rejected.conflict", {
        command: t(rejection.labelKey, { defaultValue: rejection.labelKey }),
      });
    case "locked":
      return t("shortcuts.rejected.locked");
    case "cannot-remove-last":
      return t("shortcuts.rejected.cannot_remove_last");
    case "too-many-keys":
      return t("shortcuts.rejected.too_many_keys");
    case "too-many-slots":
      return t("shortcuts.rejected.too_many_slots");
    case "invalid-shape":
      return t("shortcuts.rejected.invalid_shape");
    case "invalid-slot":
      return t("shortcuts.rejected.invalid_slot");
    case "duplicate":
      return t("shortcuts.rejected.duplicate");
    case "unknown-command":
      return t("shortcuts.rejected.unknown_command");
    default:
      assertNever(rejection);
      return t("shortcuts.rejected.invalid_shape");
  }
}

/**
 * The Settings section. Reads the session snapshot through `getOverrides()`
 * and re-renders on a tick counter: copying the whole record into state on
 * every notify would defeat the store's single-source-of-truth design.
 */
export function ShortcutsSection(): React.JSX.Element {
  const { t } = useTranslation();
  const [, setTick] = useState(0);
  const [recording, setRecording] = useState<Recording | null>(null);
  const [isResetOpen, setIsResetOpen] = useState(false);
  /**
   * The section is ONE disclosure, collapsed by default. Per-group disclosures
   * were tried first and did not shorten the page: the nine headings were
   * themselves nine 48px rows. With a single toggle the closed section is one
   * row, and the group names become compact labels inside the panel.
   */
  const [isSectionOpen, setIsSectionOpen] = useState(false);
  /**
   * Which groups the user has opened INSIDE the panel. Two levels on purpose:
   * the section toggle keeps the closed page at one row, and the per-group
   * toggles keep a forty-command list navigable once it is open. A Set makes
   * the group toggle a pure add/delete with no duplicate handling.
   */
  const [openGroups, setOpenGroups] = useState<ReadonlySet<ShortcutGroupKey>>(
    () => new Set<ShortcutGroupKey>(),
  );
  const recordingCellRef = useRef<HTMLButtonElement | null>(null);
  const inactivityTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return subscribeOverrides(() => {
      setTick((value) => value + 1);
    });
  }, []);

  const clearInactivityTimer = useCallback(() => {
    if (inactivityTimerRef.current === null) return;
    window.clearTimeout(inactivityTimerRef.current);
    inactivityTimerRef.current = null;
  }, []);

  const stopRecording = useCallback(() => {
    clearInactivityTimer();
    setRecording(null);
  }, [clearInactivityTimer]);

  /**
   * Group toggle. It cancels an in-flight recording first: collapsing the group
   * that owns the recording cell would otherwise leave a window listener
   * capturing keys for a cell that is no longer on screen.
   */
  const toggleGroup = useCallback(
    (group: ShortcutGroupKey) => {
      stopRecording();
      setOpenGroups((previous) => {
        const next = new Set(previous);
        if (next.has(group)) next.delete(group);
        else next.add(group);
        return next;
      });
    },
    [stopRecording],
  );

  const startRecording = useCallback(
    (target: Recording) => {
      // Entering another cell cancels the previous one by replacement; the
      // timer is cleared first so it cannot fire against the new target.
      clearInactivityTimer();
      setRecording(target);
    },
    [clearInactivityTimer],
  );

  /**
   * One commit path for every edit. A rejected change is never persisted, so
   * "revert" is simply "do not apply" — the cell keeps showing the chord it
   * already had, which is the truth about what the app is using.
   */
  const commitChange = useCallback(
    (change: ShortcutChange) => {
      if (!change.ok) {
        showErrorToast(rejectionMessage(change.rejection, t));
        return;
      }
      // A failed write still leaves the chord live for this session, so the
      // toast says exactly that instead of pretending the edit did nothing.
      if (!commitOverrides(change.overrides)) {
        showErrorToast(t("shortcuts.saved_not_persisted"));
      }
    },
    [t],
  );

  const handleRemove = useCallback(
    (commandId: PlayerCommandId, slotIndex: number) => {
      // The ✕ only renders where removal is legal; a rejection here means the
      // snapshot moved under us (another window, a stale tab) — surface it.
      commitChange(removeBinding(commandId, slotIndex, getOverrides()));
    },
    [commitChange],
  );

  // The recorder owns EVERY key while it is open: capture + stopPropagation is
  // what keeps the real command (and any dialog/menu behind this screen) from
  // reacting to the chord the user is trying to capture.
  useEffect(() => {
    if (recording === null) return;

    const armInactivityTimer = () => {
      clearInactivityTimer();
      inactivityTimerRef.current = window.setTimeout(() => {
        inactivityTimerRef.current = null;
        setRecording(null);
      }, INACTIVITY_CANCEL_MS);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      // stopPropagation keeps the event away from every bubble-phase listener
      // and from React's root container; stopImmediatePropagation also silences
      // any window listener registered after this one. Together they make the
      // recorder opaque: the chord being captured cannot also run a command,
      // flip a mode, or reach a dialog behind this screen.
      event.stopImmediatePropagation();
      event.stopPropagation();
      event.preventDefault();

      // Escape cancels the recording only. The stopPropagation above already
      // ran, so a dialog behind this screen stays open.
      if (event.key === "Escape") {
        stopRecording();
        return;
      }

      armInactivityTimer();

      // A bare modifier is the user reaching for a chord, not a chord.
      const binding = bindingFromEvent(event);
      if (binding === null) return;

      const overrides = getOverrides();
      const change =
        recording.mode === "add"
          ? addBinding(recording.commandId, binding, overrides)
          : setBinding(
              recording.commandId,
              recording.slotIndex,
              binding,
              overrides,
            );
      stopRecording();
      commitChange(change);
    };

    armInactivityTimer();
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
      clearInactivityTimer();
    };
  }, [recording, commitChange, stopRecording, clearInactivityTimer]);

  // Clicking anywhere outside the recording cell abandons the edit.
  useClickOutside(recordingCellRef, stopRecording, recording !== null);

  const handleConfirmReset = useCallback(() => {
    setIsResetOpen(false);
    if (!commitOverrides(resetAll())) {
      showErrorToast(t("shortcuts.saved_not_persisted"));
      return;
    }
    showSuccessToast(t("shortcuts.reset_all_done"));
  }, [t]);

  const overrides = getOverrides();

  return (
    <div data-testid="shortcuts-section" className={SETTINGS_GROUP_CLASS}>
      {/* ONE disclosure for the whole section. Nine per-group headings were
          themselves nine 48px rows, so collapsing the groups barely shortened
          the page; a single closed row is 80px total, and the group names
          become compact labels inside the panel instead of controls.

          The chevron is right-aligned (justify-between over a flexible button)
          rather than hugging the title: every other Settings row puts its
          control at the right edge, so this reads as the same column.

          This section is the one group whose label is a control, so it keeps
          the h3 toggle instead of `SettingsGroupHeader`; only the row tokens
          and the description line are shared. */}
      <div className={SETTINGS_ROW_CLASS}>
        <button
          type="button"
          data-testid="shortcuts-section-toggle"
          aria-expanded={isSectionOpen}
          aria-controls="shortcuts-section-panel"
          onClick={() => {
            stopRecording();
            setIsSectionOpen((previous) => !previous);
          }}
          className="flex flex-1 items-center justify-between gap-4 text-left rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 group min-w-0"
        >
          <span className="flex items-center gap-4 min-w-0">
            <span className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
              <Keyboard
                aria-hidden="true"
                className="w-6 h-6 text-brand-text"
              />
            </span>
            <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100 truncate">
              {t("shortcuts.section_title")}
            </h3>
          </span>
          <ChevronDown
            aria-hidden="true"
            data-testid="shortcuts-section-chevron"
            // Same box as the ✕/＋ icon buttons: a 16px glyph inside p-1. The
            // old 20px bare glyph aligned its right EDGE but not its optical
            // centre, so the arrow read as sitting in a different column.
            className={`${CHEVRON_ICON_SIZE_CLASS} shrink-0 ${CHEVRON_BOX_CLASS} text-gray-400 group-hover:text-brand-text transition-transform duration-200 ${
              isSectionOpen ? "rotate-180" : ""
            }`}
          />
        </button>
      </div>

      {/* One-line purpose, always visible: the closed section is otherwise a
          single icon + title row, and "Review and rebind keyboard shortcuts"
          tells a first-time user what opening it buys them. `mt-1` is the same
          4px step a group header uses between label and description; `px-3`
          keeps it on the same axis as every other line on the page. */}
      <p className={`${SETTINGS_GROUP_DESCRIPTION_CLASS} mt-1 px-3`}>
        {t("settings.shortcuts_desc")}
      </p>

      {/* WCAG 4.1.3: the recorder is a mode, and a mode must be announced. */}
      <div
        role="status"
        aria-live="polite"
        data-testid="shortcut-recording-status"
        className="sr-only"
      >
        {recording === null ? "" : t("shortcuts.press_keys")}
      </div>

      <div
        id="shortcuts-section-panel"
        data-testid="shortcuts-section-panel"
        // Same tree guide as the group panels, one level up: a hairline under the
        // CENTRE of the section's 48px tile brackets the nine group rows to the
        // section itself. Geometry, so the two guides line up: the section row is
        // inset 12px (`SETTINGS_ROW_CLASS`), so the tile centre sits at
        // 12+24=36px and `ml-9` puts this border exactly there. This border
        // lands at 36+1+8=45px and each group tile starts there too, so the child
        // guide (ml-[56px]) falls exactly under each group's centre.
        className={`flex flex-col gap-2${
          isSectionOpen
            ? " ml-9 border-l border-gray-200 pl-2 dark:border-[#2f3036]"
            : ""
        }`}
      >
        {isSectionOpen
          ? SHORTCUT_GROUP_KEYS.map((groupKey) => {
              const GroupIcon = GROUP_ICONS[groupKey];
              const isGroupOpen = openGroups.has(groupKey);
              return (
                <div key={groupKey} data-testid={`shortcut-group-${groupKey}`}>
                  {/* Indented one step against the section row, which is how
                      this app (and any hierarchy) says "this is a child". Same
                      row tokens and the same sizes as every Settings row - only
                      the position moves, so a group cannot read as a sibling of
                      the section itself. */}
                  <button
                    type="button"
                    data-testid={`shortcut-group-toggle-${groupKey}`}
                    aria-expanded={isGroupOpen}
                    aria-controls={`shortcut-group-panel-${groupKey}`}
                    onClick={() => {
                      toggleGroup(groupKey);
                    }}
                    className="w-full flex items-center gap-4 pl-8 pt-2 pb-2 text-left rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 group"
                  >
                    <span className="w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0">
                      <GroupIcon
                        aria-hidden="true"
                        className="w-6 h-6 text-brand-text"
                      />
                    </span>
                    <span className="text-base font-semibold text-gray-900 dark:text-gray-100 flex-1 min-w-0 truncate">
                      {t(`shortcuts.group.${groupKey}`)}
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      data-testid={`shortcut-group-chevron-${groupKey}`}
                      // Same 20px glyph in a 24px box as the section
                      // chevron above (see CHEVRON_ICON_SIZE_CLASS).
                      className={`${CHEVRON_ICON_SIZE_CLASS} shrink-0 ${CHEVRON_BOX_CLASS} text-gray-400 group-hover:text-brand-text transition-transform duration-200 ${
                        isGroupOpen ? "rotate-180" : ""
                      }`}
                    />
                  </button>
                  <div
                    id={`shortcut-group-panel-${groupKey}`}
                    data-testid={`shortcut-group-panel-${groupKey}`}
                    // Tree guide: a single hairline running down the left of the
                    // children, so a run of sibling command rows is visually
                    // bracketed to the group above instead of floating as a
                    // loose list. It sits under the CENTRE of the group's 48px
                    // tile (pl-8 + 24 = 56px), and the children's pl-10 lands
                    // their labels on the group label's own x. Same hairline
                    // token the slot dividers use.
                    className={
                      isGroupOpen
                        ? "ml-[56px] border-l border-gray-200 dark:border-[#2f3036] pl-10"
                        : undefined
                    }
                  >
                    {isGroupOpen
                      ? SHORTCUT_GROUP_COMMAND_IDS[groupKey].map(
                          (commandId) => (
                            <ShortcutRow
                              key={commandId}
                              command={commandById(commandId)}
                              overrides={overrides}
                              recording={recording}
                              recordingCellRef={recordingCellRef}
                              onStartRecording={startRecording}
                              onRemove={handleRemove}
                            />
                          ),
                        )
                      : null}
                  </div>
                </div>
              );
            })
          : null}
        {/* Action row: Angular Material puts panel actions at the BOTTOM of the
            expanded panel (`<mat-action-row>`), visible only when open. Keeping
            "Reset all" beside the chevron gave two competing right-edge
            affordances in one row, and NN/G treats the chevron as a STATE
            indicator rather than a peer of an action button. */}
        {isSectionOpen ? (
          <div className="flex items-center justify-end pt-4 pb-2">
            <button
              type="button"
              onClick={() => {
                stopRecording();
                setIsResetOpen(true);
              }}
              className={PRIMARY_BUTTON_CLASS}
            >
              {t("shortcuts.reset_all")}
            </button>
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        isOpen={isResetOpen}
        title={t("shortcuts.reset_all_title")}
        body={t("shortcuts.reset_all_body")}
        confirmLabel={t("shortcuts.reset_all")}
        cancelLabel={t("common.cancel")}
        onClose={() => {
          setIsResetOpen(false);
        }}
        onConfirm={handleConfirmReset}
        isOperating={false}
      />
    </div>
  );
}
