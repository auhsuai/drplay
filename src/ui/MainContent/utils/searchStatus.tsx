import type { TFunction } from "i18next";
import { LoaderCircle } from "lucide-react";

/**
 * The hybrid search's ONE spinner, as markup. Both places that can need it — an
 * empty result set while a half is still answering, and a list already showing
 * local hits while Drive is still answering — render this exact markup, and
 * those branches are mutually exclusive, so the DOM never carries two spinners
 * (and the list is never replaced by one). Same role="status" contract as the
 * skeleton.
 *
 * A plain render helper (not a component): the file already declares exactly
 * one component, and `t` is passed in so nothing here depends on hook order.
 */
export function searchLoadingIndicator(t: TFunction, padding: string) {
  return (
    <div
      role="status"
      aria-label={t("drive.searching")}
      className={`flex items-center justify-center gap-2 text-gray-500 text-sm text-center ${padding}`}
    >
      <LoaderCircle className="w-4 h-4 animate-spin" aria-hidden />
      {t("drive.searching")}
    </div>
  );
}
