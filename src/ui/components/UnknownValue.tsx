import {
  formatUnknownValue,
  isUnknownValueDisplay,
  type DisplayValue,
} from "../../utils/unknownValue";

interface UnknownValueProps {
  readonly value: DisplayValue;
  /** Layout/typography classes shared by known and unknown values. */
  readonly className?: string | undefined;
  /** Color classes used when the value is known. */
  readonly knownClassName?: string | undefined;
  /** Color classes used for the muted em dash when the value is unknown. */
  readonly unknownClassName?: string | undefined;
  /** Optional tooltip (e.g. a truncated column value's full text). */
  readonly title?: string | undefined;
  /** Identifies which list column this cell belongs to. */
  readonly dataColumn?: string | undefined;
}

const DEFAULT_UNKNOWN_CLASS = "text-gray-400 dark:text-gray-500";

/**
 * Shared display for metadata/value fields: missing or unknown values render
 * as a muted em dash instead of a fabricated value.
 */
export function UnknownValue({
  value,
  className,
  knownClassName,
  unknownClassName = DEFAULT_UNKNOWN_CLASS,
  title,
  dataColumn,
}: UnknownValueProps) {
  const unknown = isUnknownValueDisplay(value);
  const classes = [
    className ?? "",
    unknown ? unknownClassName : (knownClassName ?? ""),
  ]
    .filter((part) => part !== "")
    .join(" ");
  return (
    <span
      data-testid="unknown-value"
      data-unknown={unknown ? "true" : undefined}
      data-column={dataColumn}
      title={title}
      className={classes === "" ? undefined : classes}
    >
      {unknown ? formatUnknownValue(undefined) : formatUnknownValue(value)}
    </span>
  );
}
