import { useEffect, useRef } from "react";
import {
  createMeterBallisticsState,
  isPeakInRedZone,
  stepMeterBallistics,
  type MeterBallisticsState,
} from "../../audioEditor/meterBallistics";
import {
  METER_COLORS,
  METER_MARKS,
  METER_MAX_DB,
  METER_MIN_DB,
  METER_RED_ZONE_PERCENT,
  METER_RED_ZONE_START_DB,
  METER_SILENCE_DB,
  clampMeterDb,
  dbToMeterPercent,
} from "../../audioEditor/meterScale";

const METER_RAIL_WIDTH_PX = 10;
const METER_LABEL_WIDTH_PX = 22;
const METER_GAP_PX = 4;
const METER_VERTICAL_PADDING_PX = 4;
const METER_LABEL_FONT_PX = 9;
const METER_PEAK_LINE_HEIGHT_PX = 2;

function applyMeterDom(
  root: HTMLDivElement,
  fill: HTMLDivElement,
  peak: HTMLDivElement,
  state: MeterBallisticsState,
): void {
  fill.style.height = `${String(dbToMeterPercent(state.levelDb))}%`;
  fill.style.background =
    state.levelDb >= METER_RED_ZONE_START_DB
      ? METER_COLORS.fillRed
      : METER_COLORS.fill;
  peak.style.bottom = `${String(dbToMeterPercent(state.peakDb))}%`;
  peak.style.background = isPeakInRedZone(state.peakDb)
    ? METER_COLORS.peakRed
    : METER_COLORS.peak;
  peak.style.opacity = state.peakDb > METER_MIN_DB ? "1" : "0";
  peak.dataset.peakDb = String(state.peakDb);
  root.dataset.levelDb = String(state.levelDb);
  root.setAttribute(
    "aria-valuenow",
    String(Math.round(state.levelDb * 10) / 10),
  );
}

export function TrackMeter({
  trackId,
  levelDb,
}: {
  trackId: string;
  levelDb: number;
}) {
  const rawDbRef = useRef(clampMeterDb(levelDb));
  const stateRef = useRef<MeterBallisticsState>(createMeterBallisticsState());
  const lastTimestampRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const peakRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    rawDbRef.current = clampMeterDb(levelDb);
  }, [levelDb]);

  // First mount / switched track starts from the floor with no history.
  useEffect(() => {
    stateRef.current = createMeterBallisticsState();
    lastTimestampRef.current = null;
    const root = rootRef.current;
    const fill = fillRef.current;
    const peak = peakRef.current;
    if (root && fill && peak) {
      applyMeterDom(root, fill, peak, stateRef.current);
    }
  }, [trackId]);

  useEffect(() => {
    let cancelled = false;
    let rafId = 0;
    const tick = (timestamp: number) => {
      if (cancelled) return;
      const previous = lastTimestampRef.current;
      lastTimestampRef.current = timestamp;
      const dtMs = previous === null ? 0 : timestamp - previous;
      stateRef.current = stepMeterBallistics(
        stateRef.current,
        rawDbRef.current,
        dtMs,
      );
      const root = rootRef.current;
      const fill = fillRef.current;
      const peak = peakRef.current;
      if (root && fill && peak) {
        applyMeterDom(root, fill, peak, stateRef.current);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, []);

  const redZoneHeightPercent = 100 - METER_RED_ZONE_PERCENT;

  return (
    <div
      ref={rootRef}
      data-testid={`editor-meter-${trackId}`}
      data-level-db={String(METER_SILENCE_DB)}
      role="meter"
      aria-label={`Level meter ${trackId}`}
      aria-valuemin={METER_MIN_DB}
      aria-valuemax={METER_MAX_DB}
      aria-valuenow={METER_SILENCE_DB}
      className="flex items-stretch shrink-0 select-none"
      style={{
        width: METER_RAIL_WIDTH_PX + METER_LABEL_WIDTH_PX + METER_GAP_PX,
        paddingTop: METER_VERTICAL_PADDING_PX,
        paddingBottom: METER_VERTICAL_PADDING_PX,
        boxSizing: "border-box",
      }}
    >
      <div
        data-testid={`editor-meter-rail-${trackId}`}
        className="relative h-full overflow-hidden"
        style={{
          width: METER_RAIL_WIDTH_PX,
          background: METER_COLORS.railBackground,
          border: `1px solid ${METER_COLORS.railBorder}`,
          borderRadius: 2,
          boxSizing: "border-box",
        }}
      >
        <div
          data-testid={`editor-meter-redzone-${trackId}`}
          aria-hidden="true"
          className="absolute left-0 right-0"
          style={{
            top: "0%",
            height: `${String(redZoneHeightPercent)}%`,
            background: METER_COLORS.redZoneBackground,
            borderBottom: `1px solid ${METER_COLORS.redZoneBorder}`,
            boxSizing: "border-box",
          }}
        />
        <div
          ref={fillRef}
          data-testid={`editor-meter-fill-${trackId}`}
          aria-hidden="true"
          className="absolute left-0 right-0 bottom-0"
          style={{
            height: "0%",
            background: METER_COLORS.fill,
          }}
        />
        {METER_MARKS.map((mark) => (
          <div
            key={mark.db}
            data-testid={`editor-meter-tick-${trackId}-${String(mark.db)}`}
            aria-hidden="true"
            className="absolute left-0 right-0"
            style={{
              bottom: `${String(mark.percent)}%`,
              height: 1,
              background: mark.red ? METER_COLORS.tickRed : METER_COLORS.tick,
            }}
          />
        ))}
        {/* Inset lane by the marker height so bottom 0%/100% stays inside the
            overflow-hidden rail instead of clipping the 2px peak line. */}
        <div
          data-testid={`editor-meter-peak-lane-${trackId}`}
          aria-hidden="true"
          className="absolute left-0 right-0"
          style={{
            bottom: 0,
            height: `calc(100% - ${String(METER_PEAK_LINE_HEIGHT_PX)}px)`,
          }}
        >
          <div
            ref={peakRef}
            data-testid={`editor-meter-peak-${trackId}`}
            data-peak-db={String(METER_MIN_DB)}
            aria-hidden="true"
            className="absolute left-0 right-0"
            style={{
              bottom: "0%",
              height: METER_PEAK_LINE_HEIGHT_PX,
              background: METER_COLORS.peak,
              opacity: 0,
            }}
          />
        </div>
      </div>
      <div
        className="relative h-full"
        style={{ width: METER_LABEL_WIDTH_PX, marginLeft: METER_GAP_PX }}
        aria-hidden="true"
      >
        {METER_MARKS.map((mark) => (
          <span
            key={mark.db}
            data-testid={`editor-meter-mark-${trackId}-${String(mark.db)}`}
            data-db={mark.db}
            className="absolute left-0 whitespace-nowrap"
            style={{
              bottom: `${String(mark.percent)}%`,
              transform: "translateY(50%)",
              fontSize: METER_LABEL_FONT_PX,
              lineHeight: 1,
              fontVariantNumeric: "tabular-nums",
              color: mark.red ? METER_COLORS.labelRed : METER_COLORS.label,
            }}
          >
            {mark.label}
          </span>
        ))}
      </div>
    </div>
  );
}
