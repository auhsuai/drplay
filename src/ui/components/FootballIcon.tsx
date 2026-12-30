import type { SVGProps } from "react";

/**
 * lucide-football artwork (lucide-react 1.22.0 does not export `Football`).
 * Paths/circle/viewBox/stroke props are the exact SVG supplied for Sports.
 */
export function FootballIcon({
  className,
  ...props
}: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`lucide lucide-football${className ? ` ${className}` : ""}`}
      aria-hidden="true"
      {...props}
    >
      <path d="m12 7.055-4.703 3.417-2.905-.944" />
      <path d="m15.651 21.312 1.051-2.84-1.795-2.471 1.797-5.53L12 7.056V4" />
      <path d="m16.702 18.472 3.026-.122" />
      <path d="m16.704 10.472 2.905-.944.819-2.915" />
      <path d="m19.609 9.528 2.376 1.877" />
      <path d="m3.573 6.612.819 2.916-2.376 1.877" />
      <path d="M7.297 10.472 9.094 16h5.813" />
      <path d="m8.35 21.312-1.052-2.84-3.026-.122" />
      <path d="m9.094 16-1.796 2.472" />
      <path d="M9.48 2.32 12 4l2.52-1.68" />
      <circle cx="12" cy="12" r="10" />
    </svg>
  );
}
