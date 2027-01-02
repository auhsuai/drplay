import { useTranslation } from "react-i18next";
import type { SportsRootTab } from "../../utils/sportsRootTab";

const TAB_BASE_CLASS =
  "px-3.5 py-1.5 rounded-lg text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40";

export function SportsRootTabs({
  value,
  onChange,
}: {
  value: SportsRootTab;
  onChange: (tab: SportsRootTab) => void;
}) {
  const { t } = useTranslation();
  const tabs: readonly { id: SportsRootTab; label: string }[] = [
    { id: "matches", label: t("sports.tabs.matches") },
    { id: "recordings", label: t("sports.tabs.recordings") },
  ];
  return (
    <div
      role="tablist"
      aria-label={t("sports.root_name")}
      className="inline-flex items-center gap-1 rounded-xl bg-gray-100 dark:bg-[#202124] p-1 mb-3"
    >
      {tabs.map((tab) => {
        const active = tab.id === value;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`sports-tab-${tab.id}`}
            aria-selected={active}
            data-testid={`sports-tab-${tab.id}`}
            onClick={() => {
              onChange(tab.id);
            }}
            className={`${TAB_BASE_CLASS} ${
              active
                ? "bg-white dark:bg-[#2a2b2f] text-brand-text shadow-sm"
                : "text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white"
            }`}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}
