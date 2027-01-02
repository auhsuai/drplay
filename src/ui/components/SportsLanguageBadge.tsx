import { useTranslation } from "react-i18next";
import type { SportsLanguage } from "../../utils/sportsSources";

export interface SportsLanguageBadgeProps {
  language?: SportsLanguage | null | undefined;
  testId: string;
}

/** VN/EN commentary language pill shared by the source detail and player panel. */
export function SportsLanguageBadge({
  language,
  testId,
}: SportsLanguageBadgeProps) {
  const { t } = useTranslation();
  if (language !== "vi" && language !== "en") return null;
  const label = t(
    language === "vi" ? "sports.language.vi" : "sports.language.en",
  );
  const accessible = t(
    language === "vi" ? "sports.language.vi_label" : "sports.language.en_label",
  );
  return (
    <span
      data-testid={testId}
      data-language={language}
      aria-label={accessible}
      title={accessible}
      className="shrink-0 rounded bg-gray-200 dark:bg-[#33343a] px-1.5 py-0.5 text-[10px] font-bold leading-none text-gray-700 dark:text-gray-200"
    >
      {label}
    </span>
  );
}
