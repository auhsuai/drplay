import type { ComponentType } from "react";
import { Heart, History, Settings } from "lucide-react";
import type enTranslation from "../../../../locales/en/translation.json";
import type { SyncCategory } from "../../../../utils/sync/syncSettings";
import type { SyncResultKind } from "../../../../utils/sync/syncState";
import { SETTINGS_GROUP_DESCRIPTION_CLASS } from "../SettingsGroupHeader";

/**
 * A `settings.*` copy key derived from the shipped `en` resources.
 *
 * The repo type-checks translation keys against that JSON (`i18next.d.ts`), so
 * the tables below are typed with the same union: a typo is a compile error
 * instead of a missing string on screen. Only STRING-valued entries count — an
 * object branch (`playback_components`) is not a key you can render.
 */
export type SettingsCopyKey = {
  [
    K in keyof typeof enTranslation.settings
  ]: (typeof enTranslation.settings)[K] extends string
    ? `settings.${K}`
    : never;
}[keyof typeof enTranslation.settings];

/**
 * The "Sync" group: what this device publishes to the account's sync server, and
 * the one destructive action that removes it.
 *
 * ## Why the master switch is state, not a read
 *
 * The switch is the only control here that changes what the REST of the app
 * does — it binds and unbinds the whole schedule. Reading `isSyncEnabled()` at
 * render would paint the right box and change nothing else, so the section keeps
 * the value in state, writes it through `setSyncEnabled` (which announces the
 * change in this window, see `SYNC_ENABLED_CHANGED_EVENT`) and derives every
 * other control's `disabled` from that one value. `useAccountSync` follows the
 * same announcement, so flipping this box starts or stops the timers without a
 * relaunch.
 *
 * ## Why the three category switches keep their own state
 *
 * `configuredCategories` on the hook is the snapshot the LAST cycle used; it can
 * only refresh when the engine runs, so binding a checkbox to it would make a
 * click look ignored until the next push (and impossible to see at all in manual
 * mode). The sub-switches therefore read `isSyncCategoryEnabled` once, keep the
 * value locally, and write through `setSyncCategoryEnabled` — the storage keys
 * stay the single source of truth, the local copy only mirrors them.
 *
 * ## Why export/import ignore the master switch
 *
 * The two file rows move EVERYTHING the sync feature knows — settings, watch
 * history & positions, favorites, playlists & pins — through a file the user picks on
 * THIS machine (`utils/sync/syncTransfer`), and they merge with the very same
 * rules the cloud path uses. No server, no account, no timer is involved, so
 * disabling them with the master switch would hide the only way to back up (or
 * carry off) a device whose sync is off — exactly the user who needs it. They
 * are therefore always enabled; only the cloud actions and the mode/category
 * controls follow the switch.
 */

/** Error-log source; keeps every line of this section greppable. */
export const LOG_SOURCE = "settings/sync-section";

/** Error NAME only: a DOM/IndexedDB message can quote a path or a row payload. */
export function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/**
 * Count pins defensively: a collections document from before Pin to Top has no
 * `pins` key, so the runtime shape is checked instead of trusting the type.
 */
export function countPins(collections: { pins?: unknown }): number {
  return Array.isArray(collections.pins) ? collections.pins.length : 0;
}

export const TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
export const ICON_CLASS = "w-6 h-6 text-brand-text";
export const LABEL_CLASS = "text-base font-semibold text-gray-900 dark:text-gray-100";
/** Same 14px muted line the group descriptions use. */
export const NOTE_CLASS = SETTINGS_GROUP_DESCRIPTION_CLASS;

/** The Settings page's primary button, unchanged (change folder, open trash…). */
export const PRIMARY_BUTTON_CLASS =
  "px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent disabled:opacity-50 disabled:cursor-not-allowed";
/**
 * The secondary button: a real button, not a line of text.
 *
 * Every colour is one this page already ships — the tint and hover are
 * `OptionDropdown`'s picker fill — so the four file/cloud buttons read as
 * clickable without introducing a fifth grey. The transparent 1px border keeps
 * the same box size without drawing an outline. `shrink-0` keeps them from
 * being squeezed by the label block.
 */
export const SECONDARY_BUTTON_CLASS =
  "px-5 py-2.5 rounded-xl text-sm font-medium text-gray-900 dark:text-white bg-gray-100 dark:bg-[#1f2024] border border-transparent hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0";
/**
 * The wipe trigger. Destructive red pair (`text-red-500 dark:text-red-400`),
 * the same one the app's error badges and delete actions use; the hover fill is
 * the dialog's own.
 */
export const WIPE_BUTTON_CLASS =
  "px-5 py-2.5 rounded-xl text-sm font-medium text-red-500 dark:text-red-400 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0";

/** Reading time before the irreversible cloud delete can be confirmed. */
export const WIPE_COUNTDOWN_SECONDS = 5;

/** Row copy + write target for one synced category, in the order users see it. */
export const CATEGORY_ROWS: readonly {
  category: SyncCategory;
  labelKey: SettingsCopyKey;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;
}[] = [
  {
    category: "settings",
    labelKey: "settings.sync_cat_settings",
    icon: Settings,
  },
  {
    category: "history",
    labelKey: "settings.sync_cat_history",
    icon: History,
  },
  {
    category: "collections",
    labelKey: "settings.sync_cat_collections",
    icon: Heart,
  },
];

/** One status line per engine outcome: the row never invents a seventh state. */
export const STATUS_TEXT_KEYS: Record<SyncResultKind, SettingsCopyKey> = {
  ok: "settings.sync_status_ok",
  offline: "settings.sync_status_offline",
  "not-configured": "settings.sync_status_not_configured",
  unauthorized: "settings.sync_status_unauthorized",
  error: "settings.sync_status_error",
  conflict: "settings.sync_status_conflict",
};
