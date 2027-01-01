import { Link, Send, Users } from "lucide-react";
import {
  rootSourceCategory,
  type RootSource,
  type RootSourceCategory,
} from "../../utils/rootFolders";
import { FootballIcon } from "./FootballIcon";

type SourceIconProps = {
  /** Sizing classes for the icon box (e.g. "w-6 h-6"). */
  className?: string;
  /** Optional accessible name; when omitted the icon is decorative. */
  label?: string;
} & (
  | { source: RootSource; category?: never }
  | { category: RootSourceCategory; source?: never }
);

/**
 * Brand/type icon for a library source. One shared component so the root
 * filter bar, root-folder rows and the source type cards all render the same
 * Google / Telegram / Shared-with-me artwork.
 */
export function SourceIcon(props: SourceIconProps) {
  const { className = "w-5 h-5", label } = props;
  const source = "source" in props ? props.source : undefined;
  const category = "category" in props ? props.category : undefined;
  const dataSource = category ?? source;
  const icon =
    category ??
    (source === undefined || source === "shared"
      ? "shared"
      : rootSourceCategory(source));
  const a11y = label !== undefined ? { role: "img", "aria-label": label } : {};
  return (
    <span
      data-source={dataSource}
      title={label}
      className={`inline-flex items-center justify-center shrink-0 ${className}`}
      aria-hidden={label === undefined ? "true" : undefined}
      {...a11y}
    >
      {icon === "google" ? (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className="w-full h-full"
          aria-hidden="true"
        >
          <path
            d="M22.56 12.25C22.56 11.47 22.49 10.72 22.36 10H12V14.26H17.92C17.67 15.63 16.86 16.79 15.69 17.57V20.34H19.26C21.36 18.42 22.56 15.6 22.56 12.25Z"
            fill="#4285F4"
          />
          <path
            d="M12 23C14.97 23 17.46 22.02 19.26 20.34L15.69 17.57C14.71 18.23 13.46 18.63 12 18.63C9.18001 18.63 6.79001 16.73 5.92001 14.18H2.23001V17.04C4.04001 20.62 7.72001 23 12 23Z"
            fill="#34A853"
          />
          <path
            d="M5.92001 14.18C5.69001 13.52 5.56001 12.78 5.56001 12C5.56001 11.22 5.69001 10.48 5.92001 9.82V6.96H2.23001C1.49001 8.44 1.05001 10.15 1.05001 12C1.05001 13.85 1.49001 15.56 2.23001 17.04L5.92001 14.18Z"
            fill="#FBBC05"
          />
          <path
            d="M12 5.38C13.62 5.38 15.06 5.93 16.2 7.02L19.34 3.88C17.45 2.12 14.97 1.05 12 1.05C7.72001 1.05 4.04001 3.38 2.23001 6.96L5.92001 9.82C6.79001 7.27 9.18001 5.38 12 5.38Z"
            fill="#EA4335"
          />
        </svg>
      ) : icon === "telegram" ? (
        <Send className="w-full h-full" aria-hidden="true" />
      ) : icon === "link" ? (
        <Link className="w-full h-full" aria-hidden="true" />
      ) : icon === "sports" ? (
        <FootballIcon className="w-full h-full" />
      ) : (
        <Users className="w-full h-full" aria-hidden="true" />
      )}
    </span>
  );
}
