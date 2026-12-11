import { Lock, Plus, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  formatBinding,
  type KeyBinding,
} from "../../../player/commands/shortcuts/binding";
import {
  MAX_BINDING_SLOTS,
  resolveBindings,
  type ShortcutOverrides,
} from "../../../player/commands/shortcuts/override";
import type {
  PlayerCommand,
  PlayerCommandId,
} from "../../../player/commands/ids";
import type { Recording } from "./ShortcutsSection";

/**
 * The chord cell reuses `NewFolderModal`'s input look (`bg-gray-100
 * dark:bg-[#25262a] … rounded-xl px-4 py-3`), narrowed to a control width: a
 * `w-full` field would stretch across the right-hand column.
 */
const CHORD_CELL_CLASS =
  "min-w-[84px] max-w-[168px] truncate bg-gray-100 dark:bg-[#25262a] hover:bg-gray-200/70 dark:hover:bg-[#2c2d32] text-gray-900 dark:text-white text-sm font-medium rounded-xl px-4 py-2 outline-none transition-all duration-300";

/** Recording emphasis: the same brand ring the app's focused inputs use. */
const CHORD_CELL_RECORDING_CLASS = "ring-2 ring-brand-primary";

const ICON_SIZE_CLASS = "w-4 h-4";
const ICON_BOX_CLASS = "p-1";

/**
 * Icon-button language copied from `BulkDeleteConfirmModal`'s close button, so
 * the ✕/＋ affordances read as the same control family as every other dismiss
 * button in the app.
 */
const ICON_BUTTON_CLASS = `text-gray-400 hover:text-gray-900 dark:hover:text-white ${ICON_BOX_CLASS} rounded-full transition-colors`;

/**
 * Remove is destructive, so it is tinted red on hover AND at rest: a row can
 * hold up to three slots and the add/remove icons sit side by side, so the
 * neutral grey made "add another" and "remove this one" read as the same
 * control. Red is the app's existing destructive tone (`MENU_ITEM_DELETE_CLASS`).
 */
const ICON_BUTTON_REMOVE_CLASS = `text-red-500 hover:text-red-600 dark:text-red-400 dark:hover:text-red-300 ${ICON_BOX_CLASS} rounded-full transition-colors`;

/**
 * Hairline between slot groups. Same token the settings category grid uses
 * (`#2f3036` on dark), so the two separated grids read as one family.
 */
const SLOT_DIVIDER_CLASS = "w-px h-6 shrink-0 bg-gray-200 dark:bg-[#2f3036]";

/** How many leading slots came from the registry rather than the user. */
function defaultSlotCount(command: PlayerCommand): number {
  return command.defaultBindings?.length ?? 0;
}

/**
 * A slot is read-only when it is one of a `systemLocked` command's DEFAULT
 * chords: the floating PiP window runs its own Ctrl+P listener and never
 * consults this registry (`usePipViewLifecycle`). Slots the user APPENDED to
 * the same command are perfectly editable.
 */
function isLockedSlot(command: PlayerCommand, slotIndex: number): boolean {
  return command.systemLocked === true && slotIndex < defaultSlotCount(command);
}

interface ShortcutRowProps {
  command: PlayerCommand;
  overrides: ShortcutOverrides;
  recording: Recording | null;
  /** Attached to whichever cell is recording, so a click-away can cancel. */
  recordingCellRef: React.RefObject<HTMLButtonElement | null>;
  onStartRecording: (target: Recording) => void;
  onRemove: (commandId: PlayerCommandId, slotIndex: number) => void;
}

/**
 * ONE command row. Every piece of state is derived from the override rules —
 * no slot arithmetic is re-derived here, so the screen cannot disagree with
 * what `setBinding`/`removeBinding` will accept.
 */
export function ShortcutRow({
  command,
  overrides,
  recording,
  recordingCellRef,
  onStartRecording,
  onRemove,
}: ShortcutRowProps) {
  const { t } = useTranslation();
  const label = t(command.labelKey, { defaultValue: command.labelKey });
  const bindings = resolveBindings(command.id, overrides);
  const addingHere =
    recording !== null &&
    recording.mode === "add" &&
    recording.commandId === command.id;

  return (
    <div
      data-testid={`shortcut-row-${command.id}`}
      // No left padding of its own: the group panel already indents it and owns
      // the tree guide hairline, so adding a row indent here would double it.
      className="flex items-center justify-between gap-4 py-2"
    >
      {/* min-w-0 + truncate: without them a long command label refuses to
          shrink and pushes the controls, and the row cannot ellipsize.
          Same text-base size as the group row: hierarchy is carried by the
          indent, not by shrinking the type. Only the weight steps down. */}
      <p className="text-base font-medium text-gray-900 dark:text-gray-100 min-w-0 truncate">
        {label}
      </p>

      {/* NO flex-wrap: chords belong on ONE line beside their label. Wrapping
          turned a three-slot row into a vertical stack of buttons with the
          label collapsed to nothing. */}
      <div className="flex items-center justify-end gap-2 shrink-0">
        {/* The placeholder describes "no chord yet"; while the user is
            recording the first one it would contradict the live recorder. */}
        {bindings.length === 0 && !addingHere ? (
          <span className="min-w-[84px] bg-gray-100 dark:bg-[#25262a] text-gray-400 dark:text-gray-500 text-sm rounded-xl px-4 py-2 text-center">
            {t("shortcuts.not_set")}
          </span>
        ) : null}

        {bindings.map((binding: KeyBinding, slotIndex) => {
          const locked = isLockedSlot(command, slotIndex);
          const recordingHere =
            recording !== null &&
            recording.mode === "set" &&
            recording.commandId === command.id &&
            recording.slotIndex === slotIndex;
          const removable = !locked && bindings.length >= 2;

          return (
            <span
              key={`slot-${String(slotIndex)}`}
              className="flex items-center gap-1"
            >
              {/* Divider BEFORE every slot except the first: each chord + its ✕
                  is one visual group, so the eye pairs them instead of reading
                  across the whole row. */}
              {slotIndex > 0 ? (
                <span
                  aria-hidden="true"
                  className={`${SLOT_DIVIDER_CLASS} mx-1`}
                />
              ) : null}
              {locked ? (
                // A locked default is NOT a control: it renders as a static cell
                // so there is nothing to click and nothing to focus.
                <span
                  title={t("shortcuts.locked")}
                  className={`${CHORD_CELL_CLASS} opacity-50 flex items-center justify-center gap-1.5 cursor-default`}
                >
                  <Lock aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                  {formatBinding(binding)}
                </span>
              ) : (
                <button
                  ref={recordingHere ? recordingCellRef : undefined}
                  type="button"
                  aria-label={t("shortcuts.cell_label", {
                    command: label,
                    index: slotIndex + 1,
                  })}
                  onClick={() => {
                    onStartRecording({
                      commandId: command.id,
                      mode: "set",
                      slotIndex,
                    });
                  }}
                  className={`${CHORD_CELL_CLASS} cursor-pointer ${
                    recordingHere ? CHORD_CELL_RECORDING_CLASS : ""
                  }`}
                >
                  {recordingHere
                    ? t("shortcuts.press_keys")
                    : formatBinding(binding)}
                </button>
              )}

              {/* ✕ needs BOTH conditions: at least one slot would survive, and
                  this slot is not a locked default. A locked command with two
                  slots shows 🔒 on slot 0 and ✕ on slot 1. */}
              {removable ? (
                <button
                  type="button"
                  aria-label={t("shortcuts.remove_slot")}
                  onClick={() => {
                    onRemove(command.id, slotIndex);
                  }}
                  className={ICON_BUTTON_REMOVE_CLASS}
                >
                  <X aria-hidden="true" className={ICON_SIZE_CLASS} />
                </button>
              ) : null}
            </span>
          );
        })}

        {bindings.length < MAX_BINDING_SLOTS ? (
          // While recording the append, the cell REPLACES the ＋ button: the
          // recorder always looks like a chord cell, never like an icon.
          <button
            ref={addingHere ? recordingCellRef : undefined}
            type="button"
            aria-label={t("shortcuts.add_slot")}
            onClick={() => {
              onStartRecording({
                commandId: command.id,
                mode: "add",
                slotIndex: bindings.length,
              });
            }}
            className={
              addingHere
                ? `${CHORD_CELL_CLASS} cursor-pointer ${CHORD_CELL_RECORDING_CLASS}`
                : ICON_BUTTON_CLASS
            }
          >
            {addingHere ? (
              t("shortcuts.press_keys")
            ) : (
              <Plus aria-hidden="true" className={ICON_SIZE_CLASS} />
            )}
          </button>
        ) : null}
      </div>
    </div>
  );
}
