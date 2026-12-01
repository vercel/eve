import type { ReactNode, SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { readonly size?: number };

function Icon({ size = 16, children, ...props }: IconProps & { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height={size}
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.5}
      viewBox="0 0 16 16"
      width={size}
      {...props}
    >
      {children}
    </svg>
  );
}

/** Every icon shares the 16px grid above; only its drawing differs. */
function icon(children: ReactNode) {
  return (props: IconProps) => <Icon {...props}>{children}</Icon>;
}

export const ArrowUp = icon(<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />);

export const ChevronRight = icon(<path d="m6 4 4 4-4 4" />);

export const Plus = icon(<path d="M8 3v10M3 8h10" />);

export const Lock = icon(
  <>
    <rect height="6.5" rx="1.5" width="9" x="3.5" y="7" />
    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
  </>,
);

export const ArrowLeft = icon(<path d="M13 8H3M7.5 3.5 3 8l4.5 4.5" />);

export const ArrowRight = icon(<path d="M3 8h10M8.5 3.5 13 8l-4.5 4.5" />);

export const Refresh = icon(<path d="M13 8a5 5 0 1 1-1.46-3.54M13 3v2.5h-2.5" />);

export const Pointer = icon(
  <>
    <path d="m3.5 3 3.2 9.5 1.6-3.9 3.9-1.6L3.5 3Z" />
    <path d="m8.5 8.5 3.5 3.5" />
  </>,
);

export const Sparkle = icon(
  <path d="M8 2.5c.4 2.9 2.1 4.6 5 5-2.9.4-4.6 2.1-5 5-.4-2.9-2.1-4.6-5-5 2.9-.4 4.6-2.1 5-5Z" />,
);

export const Shield = icon(
  <>
    <path d="M8 2 3 4v3.5c0 3 2.1 5.4 5 6.5 2.9-1.1 5-3.5 5-6.5V4L8 2Z" />
    <path d="M8 5.5V8.5M8 10.75v.01" />
  </>,
);

export const Monitor = icon(
  <>
    <rect height="8.5" rx="1.5" width="11" x="2.5" y="2.5" />
    <path d="M6 13.5h4M8 11v2.5" />
  </>,
);

export const Expand = icon(<path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9" />);

export const Collapse = icon(<path d="M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5l4-4M6.5 9.5l-4 4" />);

export const Clock = icon(
  <>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M8 5v3l2 1.5" />
  </>,
);

const TRIANGLE = [
  [12, 4.5],
  [9.6, 8.6],
  [14.4, 8.6],
  [7.2, 12.8],
  [12, 12.8],
  [16.8, 12.8],
  [4.8, 17],
  [9.6, 17],
  [14.4, 17],
  [19.2, 17],
] as const;
const RIPPLE_DELAYS = [0, 0.16, 0.16, 0.3, 0.3, 0.3, 0.41, 0.41, 0.41, 0.41];

/** Vercel's agent indicator: ten dots in a triangle that ripple while the agent works. */
export function AgentIndicator({
  size = 18,
  active = false,
}: {
  readonly size?: number;
  readonly active?: boolean;
}) {
  return (
    <svg
      aria-hidden="true"
      className={`agent-indicator ${active ? "agent-indicator-active" : ""}`}
      height={size}
      viewBox="0 0 24 21"
      width={size}
    >
      {TRIANGLE.map(([cx, cy], index) => (
        <circle
          cx={cx}
          cy={cy}
          key={index}
          r={1.25}
          style={{ animationDelay: `${RIPPLE_DELAYS[index]}s` }}
        />
      ))}
    </svg>
  );
}
