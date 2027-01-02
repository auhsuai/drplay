import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { RootSource } from "../../utils/rootFolders";
import { SourceIcon } from "../components/SourceIcon";
import { useKeyboardCardActivationEnabled } from "../../hooks/useKeyboardCardActivation";
import {
  LIST_GAP,
  LIST_ICON_TRACK,
  LIST_ROW_PADDING,
} from "../MainContent/components/listColumnLayout";

// HHPanda, SieuTamPhim, Sports and Video source 3 are hidden shared-gate
// sources: never offered in the manual add picker.
export type PickerRootSource = Exclude<
  RootSource,
  "hhpanda" | "sieutamphim" | "sports" | "source3"
>;

const SOURCE_OPTIONS = [
  { source: "google", labelKey: "drive.source_google" },
  { source: "telegram", labelKey: "drive.source_telegram" },
  { source: "shared", labelKey: "drive.source_shared" },
] as const satisfies readonly { source: PickerRootSource; labelKey: string }[];

export interface RootSourceTypePickerProps {
  availability: Record<PickerRootSource, boolean>;
  onSelect: (source: PickerRootSource) => void;
}

export function RootSourceTypePicker({
  availability,
  onSelect,
}: RootSourceTypePickerProps) {
  const { t } = useTranslation();
  const keyboardCardNavEnabled = useKeyboardCardActivationEnabled();

  const handleKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
    source: PickerRootSource,
    available: boolean,
  ) => {
    if (!available) return;
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onSelect(source);
  };

  return (
    <div data-testid="source-type-picker" className="flex flex-col gap-3">
      {SOURCE_OPTIONS.map(({ source, labelKey }) => {
        const available = availability[source];
        const label = t(labelKey);
        return (
          <div key={source} className="relative w-full group">
            <div
              role="button"
              tabIndex={available && keyboardCardNavEnabled ? 0 : -1}
              aria-label={label}
              aria-disabled={available ? undefined : "true"}
              data-testid={`source-type-card-${source}`}
              data-source={source}
              data-keyboard-card-nav={
                keyboardCardNavEnabled ? undefined : "off"
              }
              onClick={() => {
                if (available) onSelect(source);
              }}
              onKeyDown={
                keyboardCardNavEnabled
                  ? (event) => {
                      handleKeyDown(event, source, available);
                    }
                  : undefined
              }
              className={`relative w-full rounded-xl ${
                available ? "cursor-pointer" : "cursor-not-allowed"
              }`}
            >
              <div
                className={`relative ${LIST_ROW_PADDING} rounded-xl transition-all duration-300 flex items-center ${LIST_GAP} active:scale-[0.98] w-full hover:shadow-md group-hover:-translate-y-1 ${
                  available
                    ? "bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f]"
                    : "opacity-50 bg-[#F8F9FA] dark:bg-[#202124]"
                }`}
              >
                <div
                  className={`relative ${LIST_ICON_TRACK} h-12 rounded-lg flex items-center justify-center shrink-0 overflow-hidden transition-colors bg-amber-100 dark:bg-amber-900/30 ${
                    available
                      ? "text-amber-500"
                      : "text-gray-400 dark:text-gray-500"
                  }`}
                >
                  <SourceIcon source={source} className="w-6 h-6" />
                </div>
                <div className="overflow-hidden flex-1 flex flex-col justify-center">
                  <h3
                    className={`font-semibold text-[15px] transition-colors truncate leading-tight mb-0.5 ${
                      available
                        ? "text-gray-800 dark:text-gray-200 group-hover:text-brand-text"
                        : "text-gray-500 dark:text-gray-400"
                    }`}
                  >
                    {label}
                  </h3>
                  {!available && (
                    <div className="flex items-center gap-2 text-[13px] text-gray-500 dark:text-gray-400 mt-0.5 min-w-0">
                      <span className="truncate">
                        {t("drive.service_unavailable")}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
