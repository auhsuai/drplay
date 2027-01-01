import { useTranslation } from "react-i18next";

export type WebSource = "hhpanda" | "sieutamphim" | "source3";

const LABEL_KEY = {
  hhpanda: "drive.source_hhpanda",
  sieutamphim: "drive.source_sieutamphim",
  source3: "drive.source_source3",
} as const satisfies Record<WebSource, string>;

const BADGE_CLASS: Record<WebSource, string> = {
  hhpanda:
    "bg-blue-500/10 text-blue-700 dark:bg-blue-400/20 dark:text-blue-300",
  sieutamphim:
    "bg-red-500/10 text-red-700 dark:bg-red-400/20 dark:text-red-300",
  source3:
    "bg-amber-500/15 text-amber-800 dark:bg-amber-400/20 dark:text-amber-300",
};

const BASE_CLASS =
  "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none";

export function WebSourceBadge({ source }: { source: WebSource }) {
  const { t } = useTranslation();
  return (
    <span
      data-testid="web-source-badge"
      data-web-source={source}
      className={`web-source-badge ${BASE_CLASS} ${BADGE_CLASS[source]}`}
    >
      {t(LABEL_KEY[source])}
    </span>
  );
}
