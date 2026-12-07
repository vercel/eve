import type { BusinessLogoProps } from "../types";

/** Fieldmade, the support agent template's fictional outdoor and home goods store. */
export const FIELDMADE = { forest: "#2f5a45", cream: "#f3ead7", sun: "#e8b04b" };

/** Fieldmade's mark: a cream F with a gold peak, on forest green. */
export const FieldmadeLogo = ({ size, shape = "square" }: BusinessLogoProps) => (
  <svg aria-label="Fieldmade" height={size} role="img" viewBox="0 0 64 64" width={size}>
    <rect fill={FIELDMADE.forest} height="64" rx={shape === "circle" ? 32 : 14} width="64" />
    <path d="M20 47V17h24v7H28.5v6H41v7H28.5v10z" fill={FIELDMADE.cream} />
    <path d="M33 47l6.5-9.5L46 47z" fill={FIELDMADE.sun} />
  </svg>
);
