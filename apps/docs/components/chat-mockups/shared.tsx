import type { CSSProperties, ReactNode } from "react";
import type { ChatLine } from "./types";

/** An iPhone screen at the real 393×852 aspect, in CSS px. */
export const DEVICE = { width: 260, height: 564, radius: 38 };

export const systemFont =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Helvetica, Arial, sans-serif';

export const isText = (line: ChatLine | undefined): line is Extract<ChatLine, { text: string }> =>
  line !== undefined && "text" in line;

/** Whether `lines[index]` is the last of a run from one sender, which gets the bubble tail. */
export const endsRun = (lines: ChatLine[], index: number): boolean => {
  const line = lines[index];
  const next = lines[index + 1];
  if (!line || "divider" in line) return false;
  return !next || "divider" in next || next.from !== line.from;
};

export const DeviceFrame = ({
  background,
  children,
}: {
  background: string;
  children: ReactNode;
}) => (
  <div
    style={{
      position: "relative",
      display: "flex",
      flexDirection: "column",
      width: DEVICE.width,
      height: DEVICE.height,
      borderRadius: DEVICE.radius,
      background,
      overflow: "hidden",
      flexShrink: 0,
      fontFamily: systemFont,
    }}
  >
    {children}
  </div>
);

export const ThreadFrame = ({
  background,
  children,
}: {
  background: string;
  children: ReactNode;
}) => (
  <div
    style={{
      position: "relative",
      display: "flex",
      flexDirection: "column",
      justifyContent: "flex-end",
      gap: 7,
      overflow: "hidden",
      padding: "16px 16px 18px",
      borderRadius: 24,
      background,
      fontFamily: systemFont,
      fontSize: 14,
      lineHeight: "19px",
    }}
  >
    {children}
  </div>
);

/** The status bar in the px of a native @3x screenshot of a 393 pt wide iPhone. */
const STATUS_BAR = { width: 1179, height: 162, clockX: 150, baseline: 107, clockSize: 52 };
/** One screenshot px in mockup CSS px. */
const px = DEVICE.width / STATUS_BAR.width;
/** Inter's ascender, as a fraction of the font size, for placing the clock on its baseline. */
const CLOCK_ASCENT = 0.96875;

/**
 * The iOS status bar of a 393×852 pt iPhone (14 Pro through 16), drawn in the
 * 1179×162 px coordinates of a native @3x screenshot so every glyph lands where
 * it does on the device. Geometry measured pixel by pixel on a real capture:
 * https://mylarpwallet.com/guides/iphone-status-bar-dimensions
 *
 * - Clock: SF Pro semibold 17 pt (52 px, -0.41 pt tracking), ink 131 × 38 px
 *   from x 150, y 69.
 * - Signal: four bars 10 px wide with a 16 px pitch, 14 / 21 / 29 / 37 px tall,
 *   bottom-aligned at y 105, corner radius 3 px.
 * - Wi-Fi: x 926 to 976, 37 px tall: two filled crescents about 7 px thick over
 *   a downward wedge, the tip of the fan.
 * - Battery: a filled 76 × 41 px pill from x 999 (full charge), with a 5 px cap
 *   at x 1077 at reduced opacity.
 *
 * Positions are scaled from those px to the device width.
 */
export const StatusBar = ({ color = "white" }: { color?: string }) => (
  <div
    aria-hidden
    style={{
      position: "absolute",
      top: 0,
      left: 0,
      display: "flex",
      width: DEVICE.width,
      height: STATUS_BAR.height * px,
      zIndex: 3,
    }}
  >
    {/* The clock is text rather than SVG <text>, so it renders in the bundled font. */}
    <span
      style={{
        position: "absolute",
        left: STATUS_BAR.clockX * px,
        top: (STATUS_BAR.baseline - CLOCK_ASCENT * STATUS_BAR.clockSize) * px,
        color,
        fontSize: STATUS_BAR.clockSize * px,
        fontWeight: 600,
        // SF Pro's -0.41 pt tracking at 17 pt; 1 pt is 3 screenshot px.
        letterSpacing: -0.41 * 3 * px,
        // Inter's ascender plus descender, so the box top sits one ascender above the baseline.
        lineHeight: 1.21,
      }}
    >
      9:41
    </span>
    <svg
      fill={color}
      height={STATUS_BAR.height * px}
      viewBox={`0 0 ${STATUS_BAR.width} ${STATUS_BAR.height}`}
      width={DEVICE.width}
    >
      <rect height="14" rx="3" width="10" x="846" y="91" />
      <rect height="21" rx="3" width="10" x="862" y="84" />
      <rect height="29" rx="3" width="10" x="878" y="76" />
      <rect height="37" rx="3" width="10" x="894" y="68" />
      <path
        d="M929.02 79.72A33.5 33.5 0 0 1 972.98 79.72M938.21 90.28A19.5 19.5 0 0 1 963.79 90.28"
        fill="none"
        stroke={color}
        strokeLinecap="round"
        strokeWidth={7}
      />
      <path
        d="M951 104L945.42 97.59A8.5 8.5 0 0 1 956.58 97.59Z"
        stroke={color}
        strokeLinejoin="round"
        strokeWidth={2}
      />
      <rect height="41" rx="13" width="76" x="999" y="66" />
      <path d="M1077 80h1a4 4 0 0 1 4 4v5a4 4 0 0 1-4 4h-1z" opacity={0.4} />
    </svg>
  </div>
);

/** Customer photo of a damaged box: blurred, so it only needs to read as a photo. */
const DamagedBoxPhoto = () => (
  <div
    style={{
      width: "100%",
      height: "100%",
      background:
        "radial-gradient(ellipse at 40% 45%, #c9a273 0%, #a87d4f 35%, transparent 60%), radial-gradient(ellipse at 70% 70%, #6e4f33 0%, transparent 50%), linear-gradient(160deg, #8d8a84 0%, #5e5b56 60%, #3f3d3a 100%)",
      filter: "blur(5px)",
      transform: "scale(1.1)",
    }}
  />
);

/** A prepaid return label, drawn just well enough to read as one in a thumbnail. */
/** Deterministic noise in [0, 1), for the label's 2D code and barcode. */
const noise = (index: number) => {
  const x = Math.sin(index * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
};

/**
 * The first page of the return label PDF, slightly blurred like a chat app's
 * small preview: the shapes of a shipping label read, the text does not.
 */
const ReturnLabel = () => (
  <div
    style={{
      display: "flex",
      flexDirection: "column",
      gap: 5,
      flexGrow: 1,
      minHeight: 0,
      overflow: "hidden",
      padding: "9px 10px",
      background: "#ffffff",
      color: "#111",
      fontSize: 6,
      lineHeight: "7px",
      fontFamily: systemFont,
      filter: "blur(1.1px)",
    }}
  >
    <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
      <div style={{ display: "flex", flexDirection: "column" }}>
        <span style={{ fontWeight: 700 }}>DEVON BROOKS</span>
        <span>418 ALDER ST APT 3</span>
        <span>PORTLAND OR 97205</span>
      </div>
      <span style={{ fontWeight: 700, fontSize: 8 }}>2 LBS</span>
    </div>
    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
      <div style={{ display: "flex", flexWrap: "wrap", width: 30, height: 30 }}>
        {Array.from({ length: 100 }, (_, i) => (
          <div
            key={i}
            style={{
              width: 3,
              height: 3,
              background: noise(i + 101) < 0.5 ? "#111" : "transparent",
            }}
          />
        ))}
      </div>
      <div style={{ display: "flex", flexDirection: "column" }}>
        <span style={{ fontSize: 5.5 }}>SHIP TO:</span>
        <span style={{ fontWeight: 700, fontSize: 7.5, lineHeight: "9px" }}>FIELDMADE RETURNS</span>
        <span>1200 WAREHOUSE WAY DOCK 4</span>
        <span style={{ fontWeight: 700, fontSize: 11, lineHeight: "13px" }}>NV 891 9-04</span>
      </div>
    </div>
    <div style={{ height: 3, background: "#111" }} />
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end" }}>
      <span style={{ fontWeight: 800, fontSize: 13, lineHeight: "14px" }}>GROUND</span>
      <span style={{ fontWeight: 700, fontSize: 18, lineHeight: "16px" }}>RS</span>
    </div>
    <span style={{ fontSize: 5.5 }}>TRACKING #: 1Z 4F8 E21 90 4471 2093</span>
    <div style={{ display: "flex", height: 26, gap: 1 }}>
      {Array.from({ length: 52 }, (_, i) => (
        <div
          key={i}
          style={{
            width: 1 + Math.floor(noise(i) * 3),
            background: noise(i + 500) < 0.35 ? "transparent" : "#111",
          }}
        />
      ))}
    </div>
  </div>
);

/** The file row under a document preview, as chat apps show a sent PDF. */
const FileBar = () => (
  <div
    style={{
      display: "flex",
      alignItems: "center",
      gap: 7,
      height: 36,
      padding: "0 9px",
      background: "#2c2c2e",
      color: "white",
      fontFamily: systemFont,
    }}
  >
    <span
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 20,
        height: 24,
        borderRadius: 3,
        background: "#e5483d",
        fontSize: 6,
        fontWeight: 700,
      }}
    >
      PDF
    </span>
    <span style={{ display: "flex", flexDirection: "column" }}>
      <span style={{ fontSize: 11, lineHeight: "13px", fontWeight: 500 }}>return-label.pdf</span>
      <span style={{ fontSize: 9.5, lineHeight: "12px", color: "rgba(255,255,255,0.55)" }}>
        PDF · 48 KB
      </span>
    </span>
  </div>
);

export const attachmentLabel = { photo: "Photo of a damaged box", label: "Prepaid return label" };

/**
 * A photo or the return label PDF in a chat bubble. `preview` draws only the
 * image, for email's attachment chip, which names the file itself.
 */
export const Attachment = ({
  kind,
  preview = false,
  style,
}: {
  kind: "photo" | "label";
  preview?: boolean;
  style?: CSSProperties;
}) => (
  <div
    aria-label={attachmentLabel[kind]}
    role="img"
    style={{
      display: "flex",
      flexDirection: "column",
      width: 150,
      height: kind === "label" ? (preview ? 150 : 186) : 186,
      overflow: "hidden",
      flexShrink: 0,
      ...style,
    }}
  >
    {kind === "label" ? <ReturnLabel /> : <DamagedBoxPhoto />}
    {kind === "label" && !preview ? <FileBar /> : null}
  </div>
);
