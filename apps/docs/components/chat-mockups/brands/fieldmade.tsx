import { useId } from "react";
import type { BusinessLogoProps } from "../types";

/** Fieldmade, the support agent template's fictional outdoor and home goods store. */
export const FIELDMADE = { forest: "#2f5a45", cream: "#f3ead7", sun: "#e8b04b" };

/**
 * Fieldmade's patch mark: a sun, peaks, and a pine line inside a cream-ringed
 * badge on forest green. As a square (an email sender avatar), the badge sits on
 * a rounded forest tile of the same green, so the outer ring reads as the tile.
 */
export const FieldmadeLogo = ({ size, shape = "square" }: BusinessLogoProps) => {
  const clipId = `fieldmade-patch-${useId().replaceAll(":", "")}`;
  return (
    <svg aria-label="Fieldmade" height={size} role="img" viewBox="124 74 272 272" width={size}>
      {shape === "square" ? (
        <rect fill={FIELDMADE.forest} height="272" rx="60" width="272" x="124" y="74" />
      ) : null}
      <defs>
        <clipPath id={clipId}>
          <circle cx="260" cy="210" r="122" />
        </clipPath>
      </defs>
      <circle cx="260" cy="210" r="136" fill="#2f5a45" />
      <g clipPath={`url(#${clipId})`}>
        <rect x="138" y="88" width="244" height="244" fill="#244a3a" />
        <circle cx="208" cy="164" r="22" fill="#e8b04b" />
        <path
          d="M130 216L168 180L194 198L210 188L240 210L320 204L346 174L390 206V290H130Z"
          fill="#3b6c54"
        />
        <path
          d="M158 189L168 180L180 188L174 186L169 191L164 187ZM337 182L346 174L356 181L350 180L346 184L342 180Z"
          fill="#f3ead7"
          opacity=".75"
        />
        <path
          d="M140 250L210 202L232 188L272 148L312 190L330 182L390 230V290H140Z"
          fill="#386a52"
        />
        <path d="M272 148L312 190L330 182L390 230V270L290 270L278 200L284 176Z" fill="#264c3b" />
        <path
          d="M246 174L272 148L298 176L290 180L282 173L274 182L265 174L256 181Z"
          fill="#f3ead7"
        />
        <path d="M272 148L298 176L290 180L282 173L278 177L284 164Z" fill="#d8ccb2" />
        <path d="M130 254Q200 228 270 248Q330 232 390 246V340H130Z" fill="#1f3f31" />
        <path
          d="M164 224L168.4 238.96H159.6ZM164 231.48L170.16 246.44H157.84ZM164 238.96L171.92 253.92H156.08ZM162.5 253.24h3v4.76h-3zM178 228L181.3 239.44H174.7ZM178 233.72L182.62 245.16H173.38ZM178 239.44L183.94 250.88H172.06ZM176.5 250.36h3v3.64h-3zM190 216L194.95 233.6H185.05ZM190 224.8L196.93 242.4H183.07ZM190 233.6L198.91 251.2H181.09ZM188.5 250.4h3v5.6h-3zM204 230L207.85 243.2H200.15ZM204 236.6L209.39 249.8H198.61ZM204 243.2L210.93 256.4H197.07ZM202.5 255.8h3v4.2h-3zM324 220L328.4 235.84H319.6ZM324 227.92L330.16 243.76H317.84ZM324 235.84L331.92 251.68H316.08ZM322.5 250.96h3v5.04h-3zM338 224L341.57 236.32H334.43ZM338 230.16L343 242.48H333ZM338 236.32L344.44 248.64H331.56ZM336.5 248.08h3v3.92h-3zM352 214L356.95 232.48H347.05ZM352 223.24L358.93 241.72H345.07ZM352 232.48L360.91 250.96H343.09ZM350.5 250.12h3v5.88h-3zM366 230L369.85 243.2H362.15ZM366 236.6L371.39 249.8H360.61ZM366 243.2L372.93 256.4H359.07ZM364.5 255.8h3v4.2h-3zM152 236L155.3 247.44H148.7ZM152 241.72L156.62 253.16H147.38ZM152 247.44L157.94 258.88H146.06ZM150.5 258.36h3v3.64h-3z"
          fill="#173226"
        />
        <rect x="138" y="264" width="244" height="80" fill="#244a3a" />
        <rect x="160" y="270" width="200" height="3" rx="1.5" fill="#f3ead7" opacity="1" />
        <rect x="185" y="278" width="150" height="3" rx="1.5" fill="#f3ead7" opacity="0.6" />
        <rect x="215" y="286" width="90" height="3" rx="1.5" fill="#f3ead7" opacity="0.4" />
      </g>
      <circle cx="260" cy="210" r="122" fill="none" stroke="#f3ead7" strokeWidth="5" />
    </svg>
  );
};
