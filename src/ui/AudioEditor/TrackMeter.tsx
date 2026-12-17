import {
  METER_COLORS,
  METER_MARKS,
  METER_MAX_DB,
  METER_MIN_DB,
  METER_RED_ZONE_PERCENT,
  METER_RED_ZONE_START_DB,
  clampMeterDb,
  dbToMeterPercent,
} from "../../audioEditor/meterScale";

const METER_RAIL_WIDTH_PX = 10;
const METER_LABEL_WIDTH_PX = 22;
const METER_GAP_PX = 4;
const METER_VERTICAL_PADDING_PX = 4;
const METER_LABEL_FONT_PX = 9;

export function TrackMeter({
  trackId,
  levelDb,
}: {
  trackId: string;
  levelDb: number;
}) {
  const fillPercent = dbToMeterPercent(levelDb);
  const inRedZone = levelDb >= METER_RED_ZONE_START_DB;
  const redZoneHeightPercent = 100 - METER_RED_ZONE_PERCENT;
  const clampedDb = clampMeterDb(levelDb);
  const ariaValue = Math.round(clampedDb * 10) / 10;

  return (
    <div
      data-testid={`editor-meter-${trackId}`}
      data-level-db={Number.isFinite(levelDb) ? String(levelDb) : "-inf"}
      role="meter"
      aria-label={`Level meter ${trackId}`}
      aria-valuemin={METER_MIN_DB}
      aria-valuemax={METER_MAX_DB}
      aria-valuenow={ariaValue}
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
          data-testid={`editor-meter-fill-${trackId}`}
          aria-hidden="true"
          className="absolute left-0 right-0 bottom-0"
          style={{
            height: `${String(fillPercent)}%`,
            background: inRedZone ? METER_COLORS.fillRed : METER_COLORS.fill,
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
