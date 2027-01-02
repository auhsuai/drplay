import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { usePlayerStore } from "../../store/playerStore";
import { sportsLatencySeconds } from "../../utils/sportsFormat";

/** After this sustained buffering, report it as a weak-source status line. */
export const SPORTS_LONG_BUFFER_MS = 3_000;
/** PDT delay above this is shown as high-latency status text. */
export const SPORTS_HIGH_LATENCY_MS = 12_000;

function StatusLine({ text }: { text: string }) {
  return (
    <div
      data-testid="sports-weak-status-line"
      role="status"
      aria-live="polite"
      className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 z-30 rounded-full bg-black/60 px-3 py-1 text-xs font-medium text-white backdrop-blur-sm max-w-[80%] truncate"
    >
      {text}
    </div>
  );
}

function BufferingLongLine({ text }: { text: string }) {
  const [long, setLong] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setLong(true);
    }, SPORTS_LONG_BUFFER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  if (!long) return null;
  return <StatusLine text={text} />;
}

/**
 * In-player status line for a weak live source: source switch notice, sustained
 * buffering, or high PDT latency. Short buffering stays quiet (spinner only).
 */
export function SportsPlaybackNotice({
  isBuffering,
}: {
  isBuffering: boolean;
}) {
  const { t } = useTranslation();
  const lastSwitch = usePlayerStore((state) => state.sportsLastSwitch);
  const latencyMs = usePlayerStore((state) => state.sportsLiveLatencyMs);

  if (lastSwitch !== null) {
    return (
      <StatusLine
        text={t("sports.playback.notice_switched", {
          from: lastSwitch.from,
          to: lastSwitch.to,
        })}
      />
    );
  }
  if (isBuffering) {
    return (
      <BufferingLongLine text={t("sports.playback.notice_buffering_long")} />
    );
  }
  const seconds = sportsLatencySeconds(latencyMs);
  if (seconds !== null && (latencyMs ?? 0) >= SPORTS_HIGH_LATENCY_MS) {
    return (
      <StatusLine
        text={t("sports.playback.notice_high_latency", { seconds })}
      />
    );
  }
  return null;
}
