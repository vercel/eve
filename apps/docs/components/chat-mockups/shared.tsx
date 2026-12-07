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
      boxShadow: "0 0 0 2px rgba(255,255,255,0.12), 0 24px 48px -24px rgba(0,0,0,0.6)",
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
      display: "flex",
      flexDirection: "column",
      justifyContent: "flex-end",
      gap: 7,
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

/** The status bar: time on the left, signal, Wi-Fi, and battery on the right. */
export const StatusBar = ({ color = "white" }: { color?: string }) => (
  <div
    aria-hidden
    style={{
      position: "absolute",
      top: 14,
      left: 28,
      right: 22,
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      color,
      fontSize: 13,
      fontWeight: 600,
      zIndex: 3,
    }}
  >
    <span>9:41</span>
    <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
      <svg fill={color} height={10} viewBox="0 0 15 10" width={15}>
        <rect height="3" rx="0.6" width="3" x="0" y="7" />
        <rect height="5" rx="0.6" width="3" x="4" y="5" />
        <rect height="7.5" rx="0.6" width="3" x="8" y="2.5" />
        <rect height="10" rx="0.6" width="3" x="12" y="0" />
      </svg>
      <svg
        fill="none"
        height={10}
        stroke={color}
        strokeLinecap="round"
        strokeWidth={1.6}
        viewBox="0 0 14 10"
        width={14}
      >
        <path d="M1 3.6a8.5 8.5 0 0 1 12 0M3.3 5.9a5.2 5.2 0 0 1 7.4 0" />
        <circle cx="7" cy="8.4" fill={color} r="0.9" stroke="none" />
      </svg>
      <span
        style={{
          width: 22,
          height: 11,
          borderRadius: 3.5,
          border: `1px solid ${color}`,
          opacity: 0.9,
          padding: 1.5,
        }}
      >
        <span
          style={{
            display: "block",
            width: "80%",
            height: "100%",
            borderRadius: 1.8,
            background: color,
          }}
        />
      </span>
    </span>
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
const ReturnLabel = () => (
  <div
    style={{
      display: "flex",
      flexDirection: "column",
      gap: 6,
      width: "100%",
      height: "100%",
      padding: 10,
      background: "#fbfaf7",
      color: "#111",
      fontSize: 7,
      lineHeight: "9px",
      fontFamily: systemFont,
    }}
  >
    <div style={{ fontWeight: 700, fontSize: 9 }}>UPS GROUND · RETURN SERVICE</div>
    <div>
      SHIP TO:
      <br />
      <b>FIELDMADE RETURNS</b>
      <br />
      1200 WAREHOUSE WAY, DOCK 4
    </div>
    <div style={{ height: 1, background: "#111" }} />
    <div style={{ display: "flex", height: 34, gap: 1 }}>
      {Array.from({ length: 46 }, (_, i) => (
        <div
          key={i}
          style={{
            width: [1, 2, 1, 3, 1, 2][i % 6],
            background: i % 3 === 2 ? "transparent" : "#111",
          }}
        />
      ))}
    </div>
    <div style={{ fontWeight: 700, fontSize: 9 }}>RMA-1038 · FM-1038</div>
  </div>
);

export const attachmentLabel = { photo: "Photo of a damaged box", label: "Prepaid return label" };

export const Attachment = ({ kind, style }: { kind: "photo" | "label"; style?: CSSProperties }) => (
  <div
    aria-label={attachmentLabel[kind]}
    role="img"
    style={{
      width: 150,
      height: kind === "label" ? 150 : 186,
      overflow: "hidden",
      flexShrink: 0,
      ...style,
    }}
  >
    {kind === "label" ? <ReturnLabel /> : <DamagedBoxPhoto />}
  </div>
);
