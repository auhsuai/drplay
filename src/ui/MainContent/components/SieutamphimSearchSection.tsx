import { useEffect, useState } from "react";
import { CircleAlert, Link, LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { StpSearchState } from "../../../hooks/useSieutamphimSearch";
import { coverRetrySrc, FOLDER_COVER_MAX_RETRIES } from "../../../utils/coverRetry";
import type { StpShowSummary } from "../../../utils/sieutamphimApi";
import {
  ensureStpCoverCached,
  stpCoverUrl,
} from "../../../utils/sieutamphimCovers";

function SieutamphimSearchRow({
  show,
  onSelect,
}: {
  show: StpShowSummary;
  onSelect: (show: StpShowSummary) => void;
}) {
  const initialCoverPath = show.coverPath?.trim() ?? "";
  const [coverPath, setCoverPath] = useState(initialCoverPath);
  const [failedCover, setFailedCover] = useState<{
    url: string;
    attempts: number;
  }>({ url: "", attempts: 0 });
  const poster = show.poster?.trim() ?? "";

  useEffect(() => {
    if (initialCoverPath !== "") return;
    if (poster === "") return;
    let alive = true;
    void ensureStpCoverCached(show.slug, poster).then((path) => {
      if (alive && path !== null && path.trim() !== "") setCoverPath(path);
    });
    return () => {
      alive = false;
    };
  }, [initialCoverPath, show.slug, poster]);

  // CSP img-src has no remote sieutamphim host, so the row never points <img>
  // at the remote poster: it shows the Link placeholder until the permanent
  // local cover exists, then switches to the drplay protocol cover URL.
  const localUrl = coverPath !== "" ? stpCoverUrl(coverPath) : null;
  const failedAttempts =
    localUrl !== null && failedCover.url === localUrl
      ? failedCover.attempts
      : 0;
  const src =
    localUrl !== null && failedAttempts <= FOLDER_COVER_MAX_RETRIES
      ? coverRetrySrc(localUrl, failedAttempts)
      : null;

  return (
    <button
      type="button"
      data-testid="stp-search-row"
      data-stp-slug={show.slug}
      aria-label={show.title}
      title={show.title}
      onClick={() => {
        onSelect(coverPath !== "" ? { ...show, coverPath } : show);
      }}
      className="group w-full cursor-pointer rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/50"
    >
      <div className="relative w-full rounded-xl p-3 transition-all duration-300 flex items-center gap-4 bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] hover:shadow-md active:scale-[0.98] motion-reduce:transition-none">
        {src !== null ? (
          <img
            data-testid="stp-search-cover"
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => {
              if (localUrl !== null) {
                setFailedCover({
                  url: localUrl,
                  attempts: failedAttempts + 1,
                });
              }
            }}
            className="w-12 h-12 rounded-lg object-cover shrink-0 bg-gray-200 dark:bg-[#121212]"
          />
        ) : (
          <div
            data-testid="stp-search-placeholder"
            className="relative w-12 h-12 rounded-lg flex items-center justify-center shrink-0 bg-amber-100 dark:bg-amber-900/30 text-amber-500"
            aria-hidden="true"
          >
            <Link className="w-6 h-6" />
          </div>
        )}
        <span className="overflow-hidden flex-1 min-w-0 font-semibold text-[15px] transition-colors truncate leading-tight text-gray-800 dark:text-gray-200 group-hover:text-brand-text">
          {show.title}
        </span>
      </div>
    </button>
  );
}

/**
 * SieuTamPhim show results above the existing local search list. Rows reuse
 * the OmniboxResultRow card styling so the search surface stays consistent;
 * the section only renders while a search is active and the shared gate is on
 * (the hook reports `idle` otherwise).
 */
export function SieutamphimSearchSection({
  state,
  onSelect,
}: {
  state: StpSearchState;
  onSelect: (show: StpShowSummary) => void;
}) {
  const { t } = useTranslation();
  // Idle or a settled zero-hit search renders nothing; the app's normal
  // empty-search state owns that frame instead of an STP box.
  if (
    state.status === "idle" ||
    (state.status === "success" && state.items.length === 0)
  ) {
    return null;
  }

  return (
    <section
      data-testid="stp-search-section"
      aria-label={t("stp.search.heading")}
      className="pb-3"
    >
      <div className="pb-2 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {t("stp.search.heading")}
      </div>
      {state.status === "loading" ? (
        <div
          data-testid="stp-search-loading"
          role="status"
          className="flex items-center gap-2 rounded-xl bg-[#F8F9FA] px-3 py-2.5 text-sm text-gray-500 dark:bg-[#202124] dark:text-gray-400"
        >
          <LoaderCircle className="w-4 h-4 animate-spin shrink-0" aria-hidden />
          {t("stp.search.loading")}
        </div>
      ) : state.status === "error" ? (
        <div
          data-testid="stp-search-error"
          role="status"
          className="flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2.5 text-sm font-medium text-red-600 dark:bg-red-900/20 dark:text-red-400"
        >
          <CircleAlert className="w-4 h-4 shrink-0" aria-hidden />
          {t("stp.search.error")}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {state.items.map((show) => (
            <SieutamphimSearchRow key={show.slug} show={show} onSelect={onSelect} />
          ))}
        </div>
      )}
    </section>
  );
}
