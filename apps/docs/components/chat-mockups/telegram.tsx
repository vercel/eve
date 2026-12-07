import type { ReactNode } from "react";
import { Attachment, DEVICE, DeviceFrame, StatusBar, ThreadFrame } from "./shared";
import type { ChatLine, ChatMockupProps } from "./types";

/**
 * Telegram for iOS in dark mode, matched to a current iPhone screenshot:
 * floating glass pills for the header and composer over a black wallpaper,
 * violet outgoing bubbles, and translucent incoming ones.
 */
const TG = {
  screen: "#000000",
  glass: "#1b1a1c",
  glassBorder: "rgba(255,255,255,0.09)",
  sent: "#7552ff",
  received: "#262234",
  datePill: "#241b29",
  placeholder: "#7c7c7d",
  icon: "#d9d9de",
  sentMeta: "rgba(255,255,255,0.7)",
  receivedMeta: "rgba(255,255,255,0.45)",
};

/** Header and composer controls: Telegram's 42 pt pills, at the mockup's scale. */
const CONTROL = 31;
const HEADER_HEIGHT = 40 + CONTROL;
const COMPOSER_HEIGHT = CONTROL + 22;

/** The time shown on each bubble: the last divider's time, or 9:41 AM. */
const timesOf = (lines: ChatLine[]): string[] => {
  let time = "9:41 AM";
  return lines.map((line) => {
    if ("divider" in line) {
      time = line.divider.match(/\d{1,2}:\d{2}\s?[AP]M/i)?.[0] ?? time;
    }
    return time;
  });
};

/** Telegram's read receipt: two overlapping checks. */
const ReadTicks = ({ color }: { color: string }) => (
  <svg fill="none" height={8} viewBox="0 0 16 9" width={14}>
    <path
      d="M1 4.8l2.6 2.7L9.4 1.2M6.6 6.9l.6.6L13 1.2"
      stroke={color}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.4}
    />
  </svg>
);

/** Time and read receipt, set after the text: on its last line when it fits, else below it. */
const Meta = ({ sent, time }: { sent: boolean; time: string }) => (
  <span
    style={{
      display: "flex",
      alignItems: "center",
      gap: 3,
      margin: "0 -4px -3px auto",
      paddingLeft: 8,
      fontSize: 10.5,
      lineHeight: "12px",
      color: sent ? TG.sentMeta : TG.receivedMeta,
      whiteSpace: "nowrap",
    }}
  >
    {time}
    {sent ? <ReadTicks color={TG.sentMeta} /> : null}
  </span>
);

/** The curl at the bottom corner of the last bubble in a run. */
const Tail = ({ color, sent }: { color: string; sent: boolean }) => (
  <svg
    height={14}
    style={{ position: "absolute", bottom: 0, [sent ? "right" : "left"]: -6 }}
    viewBox="0 0 7 14"
    width={7}
  >
    <path d={sent ? "M0 0C0 7 3 11.5 7 14H0Z" : "M7 0C7 7 4 11.5 0 14H7Z"} fill={color} />
  </svg>
);

const Bubble = ({
  sent,
  joinsPrevious,
  joinsNext,
  time,
  children,
}: {
  sent: boolean;
  /** The bubble above is from the same sender, so the corners between them tighten. */
  joinsPrevious: boolean;
  /** The bubble below is from the same sender; when false, this bubble ends the run and gets the tail. */
  joinsNext: boolean;
  time: string;
  children: ReactNode;
}) => {
  const color = sent ? TG.sent : TG.received;
  const side = sent ? "Right" : "Left";
  return (
    <div
      style={{
        position: "relative",
        alignSelf: sent ? "flex-end" : "flex-start",
        maxWidth: "84%",
        margin: sent ? "0 6px 0 0" : "0 0 0 6px",
        padding: "6px 10px 7px",
        borderRadius: 16,
        [`borderTop${side}Radius`]: joinsPrevious ? 6 : 16,
        [`borderBottom${side}Radius`]: joinsNext ? 6 : 0,
        background: color,
        color: "white",
        display: "flex",
        flexWrap: "wrap",
        alignItems: "flex-end",
        justifyContent: "flex-start",
      }}
    >
      {joinsNext ? null : <Tail color={color} sent={sent} />}
      <span>{children}</span>
      <Meta sent={sent} time={time} />
    </div>
  );
};

/** Telegram's file message: a white circle with a document glyph, then the name and size. */
const FileRow = ({ color, sent }: { color: string; sent: boolean }) => (
  <span style={{ display: "flex", alignItems: "center", gap: 10, padding: "2px 18px 0 0" }}>
    <span
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 40,
        height: 40,
        borderRadius: 20,
        background: "white",
        flexShrink: 0,
      }}
    >
      <svg height={17} viewBox="0 0 14 17" width={14}>
        <path
          d="M2 0h6l6 6v9a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V2a2 2 0 0 1 2-2Zm6 1v4a1 1 0 0 0 1 1h4Z"
          fill={color}
        />
      </svg>
    </span>
    <span style={{ display: "flex", flexDirection: "column" }}>
      <span style={{ fontSize: 14, lineHeight: "18px" }}>return-label.pdf</span>
      <span
        style={{ fontSize: 12, lineHeight: "16px", color: sent ? TG.sentMeta : TG.receivedMeta }}
      >
        48 KB
      </span>
    </span>
  </span>
);

/** Whether `lines[index]` and the line at `index + step` are text or media from one sender. */
const sameSender = (lines: ChatLine[], index: number, step: 1 | -1): boolean => {
  const line = lines[index];
  const other = lines[index + step];
  return (
    line !== undefined &&
    other !== undefined &&
    !("divider" in line) &&
    !("divider" in other) &&
    other.from === line.from
  );
};

const Lines = ({ lines }: { lines: ChatLine[] }) => {
  const times = timesOf(lines);
  return lines.map((line, index) => {
    if ("divider" in line) {
      return (
        <div
          key={index}
          style={{
            position: "relative",
            alignSelf: "center",
            margin: "6px 0 4px",
            padding: "2px 9px",
            borderRadius: 10,
            background: TG.datePill,
            color: "white",
            fontSize: 11.5,
            fontWeight: 500,
          }}
        >
          {line.divider.replace(/\s\d{1,2}:\d{2}\s?[AP]M/i, "")}
        </div>
      );
    }
    const sent = line.from === "customer";
    if ("attachment" in line) {
      return line.attachment === "label" ? (
        <Bubble
          joinsNext={sameSender(lines, index, 1)}
          joinsPrevious={sameSender(lines, index, -1)}
          key={index}
          sent={sent}
          time={times[index] ?? ""}
        >
          <FileRow color={sent ? TG.sent : TG.received} sent={sent} />
        </Bubble>
      ) : (
        <Attachment
          key={index}
          kind={line.attachment}
          style={{
            position: "relative",
            alignSelf: sent ? "flex-end" : "flex-start",
            borderRadius: 14,
          }}
        />
      );
    }
    return (
      <Bubble
        joinsNext={sameSender(lines, index, 1)}
        joinsPrevious={sameSender(lines, index, -1)}
        key={index}
        sent={sent}
        time={times[index] ?? ""}
      >
        {line.text}
      </Bubble>
    );
  });
};

/** Line doodles of Telegram's default pattern wallpaper. */
const DOODLES = [
  "M12 20s-7-4.4-7-9.5A3.9 3.9 0 0 1 12 8a3.9 3.9 0 0 1 7 2.5C19 15.6 12 20 12 20Z",
  "M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9Z",
  "M7 18h10a4 4 0 0 0 0-8 5 5 0 0 0-9.6-1.5A3.5 3.5 0 0 0 7 18Z",
  "M4 7h16v11H4zM4 7l8 6 8-6",
  "M12 21 4 6c5-3 11-3 16 0ZM9.5 10.5h.01M14 13h.01M12 8.5h.01",
  "M12 4a5 5 0 0 1 5 5c0 4-5 7-5 7s-5-3-5-7a5 5 0 0 1 5-5ZM12 16c-1 2 1 3 0 5",
  "M9 18V6l10-2v12M9 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM19 16a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  "M12 12a2 2 0 1 1 2 2 4 4 0 1 1-4-4 6 6 0 1 1 6 6",
];

/** Warm at the top, violet in the middle, blue at the bottom: the pattern's tint. */
const DOODLE_TINT = [
  [0x5c, 0x2f, 0x28],
  [0x4c, 0x2b, 0x5c],
  [0x2c, 0x34, 0x66],
] as const;

/** The tint at `t` (0 at the top, 1 at the bottom). SVG gradients won't work: each doodle is transformed. */
const doodleColor = (t: number) => {
  const clamped = Math.min(Math.max(t, 0), 1) * (DOODLE_TINT.length - 1);
  const index = Math.min(Math.floor(clamped), DOODLE_TINT.length - 2);
  const from = DOODLE_TINT[index];
  const to = DOODLE_TINT[index + 1];
  const mix = (channel: 0 | 1 | 2) =>
    Math.round(from[channel] + (to[channel] - from[channel]) * (clamped - index));
  return `rgb(${mix(0)},${mix(1)},${mix(2)})`;
};

/**
 * The pattern wallpaper: doodles on black, tinted warm at the top and blue at
 * the bottom like Telegram's default dark pattern. Laid out on a fixed grid.
 */
const Wallpaper = ({ height }: { height: number }) => {
  const step = 46;
  const rows = Math.ceil(height / step) + 1;
  const columns = Math.ceil(300 / step) + 1;
  return (
    <svg
      fill="none"
      height={height}
      style={{ position: "absolute", top: 0, left: 0 }}
      viewBox={`0 0 300 ${height}`}
      width={300}
    >
      <g strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.3}>
        {Array.from({ length: rows * columns }, (_, index) => {
          const row = Math.floor(index / columns);
          const column = index % columns;
          const jitter = ((row * 7 + column * 13) % 9) - 4;
          const x = column * step + (row % 2 ? step / 2 : 0) - 12 + jitter;
          const y = row * step - 8 - jitter;
          const angle = ((row * 37 + column * 53) % 40) - 20;
          return (
            <path
              d={DOODLES[(row * 3 + column) % DOODLES.length]}
              key={index}
              stroke={doodleColor(y / height)}
              transform={`translate(${x} ${y}) rotate(${angle} 12 12)`}
            />
          );
        })}
      </g>
    </svg>
  );
};

const glass = {
  background: TG.glass,
  border: `1px solid ${TG.glassBorder}`,
  boxShadow: "0 2px 10px rgba(0,0,0,0.35)",
} as const;

const Chevron = () => (
  <svg fill="none" height={13} viewBox="0 0 8 14" width={8}>
    <path
      d="M7 1 1 7l6 6"
      stroke="white"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.8}
    />
  </svg>
);

const Header = ({ name, logo }: { name: string; logo: ChatMockupProps["logo"] }) => (
  <>
    <div
      style={{
        position: "absolute",
        inset: "0 0 auto 0",
        height: HEADER_HEIGHT + 16,
        background: "linear-gradient(to bottom, #000 70%, rgba(0,0,0,0))",
        zIndex: 1,
      }}
    />
    <div
      style={{
        position: "absolute",
        top: 40,
        left: 12,
        right: 12,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        color: "white",
        zIndex: 2,
      }}
    >
      {/* Back, with the unread count Telegram shows beside it. */}
      <span
        style={{
          ...glass,
          display: "flex",
          alignItems: "center",
          gap: 6,
          height: CONTROL,
          padding: "0 6px 0 10px",
          borderRadius: CONTROL / 2,
        }}
      >
        <Chevron />
        <span
          style={{
            padding: "1px 6px",
            borderRadius: 9,
            background: "white",
            color: "black",
            fontSize: 11,
            fontWeight: 600,
            lineHeight: "14px",
          }}
        >
          12
        </span>
      </span>
      <span
        style={{
          ...glass,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          width: 124,
          height: CONTROL,
          borderRadius: CONTROL / 2,
        }}
      >
        <span style={{ fontSize: 12, fontWeight: 600, lineHeight: "14px" }}>{name}</span>
        <span style={{ fontSize: 9.5, color: TG.placeholder, lineHeight: "12px" }}>bot</span>
      </span>
      <span
        style={{
          display: "flex",
          padding: 2,
          borderRadius: CONTROL / 2 + 2,
          background: TG.glass,
          boxShadow: glass.boxShadow,
        }}
      >
        {logo ? (
          logo({ size: CONTROL - 2, shape: "circle" })
        ) : (
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: CONTROL - 2,
              height: CONTROL - 2,
              borderRadius: CONTROL / 2,
              background: "linear-gradient(to bottom, #3df0e8, #1ec8d8)",
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            {name[0]}
          </span>
        )}
      </span>
    </div>
  </>
);

const Composer = () => (
  <div
    style={{
      position: "absolute",
      inset: "auto 0 0 0",
      height: COMPOSER_HEIGHT,
      display: "flex",
      alignItems: "flex-start",
      gap: 6,
      padding: "0 10px",
      zIndex: 2,
    }}
  >
    <span
      style={{
        ...glass,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: CONTROL,
        height: CONTROL,
        borderRadius: CONTROL / 2,
      }}
    >
      <svg
        fill="none"
        height={17}
        stroke={TG.icon}
        strokeLinecap="round"
        strokeWidth={1.8}
        viewBox="0 0 24 24"
        width={17}
      >
        <path d="m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.3 3.3 0 0 1 4.7 4.7L10.2 17a1.7 1.7 0 0 1-2.4-2.4L15.5 7" />
      </svg>
    </span>
    <span
      style={{
        ...glass,
        flex: 1,
        height: CONTROL,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "0 8px 0 12px",
        borderRadius: CONTROL / 2,
        color: TG.placeholder,
        fontSize: 13.5,
      }}
    >
      Message
      {/* The sticker and emoji button. */}
      <svg
        fill="none"
        height={16}
        stroke={TG.placeholder}
        strokeWidth={1.6}
        viewBox="0 0 24 24"
        width={16}
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M12 3a9 9 0 0 0 9 9 9 9 0 0 1-9-9Z" />
      </svg>
    </span>
    <span
      style={{
        ...glass,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: CONTROL,
        height: CONTROL,
        borderRadius: CONTROL / 2,
      }}
    >
      <svg
        fill="none"
        height={17}
        stroke={TG.icon}
        strokeLinecap="round"
        strokeWidth={1.8}
        viewBox="0 0 24 24"
        width={17}
      >
        <rect height="11" rx="3" width="6" x="9" y="3" />
        <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
      </svg>
    </span>
  </div>
);

/** A Telegram chat with the business's bot, as the customer sees it. */
export const TelegramMockup = ({ conversation, logo, variant = "device" }: ChatMockupProps) => {
  if (variant === "thread") {
    return (
      <ThreadFrame background={TG.screen}>
        <Wallpaper height={480} />
        <Lines lines={conversation.lines} />
      </ThreadFrame>
    );
  }
  return (
    <DeviceFrame background={TG.screen}>
      <div style={{ position: "relative", flex: 1, fontSize: 14, lineHeight: "19px" }}>
        <Wallpaper height={DEVICE.height} />
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            justifyContent: "flex-end",
            gap: 4,
            padding: `${HEADER_HEIGHT + 8}px 8px ${COMPOSER_HEIGHT + 6}px`,
            overflow: "hidden",
          }}
        >
          <Lines lines={conversation.lines} />
        </div>
        <Header logo={logo} name={conversation.business} />
        <StatusBar />
        <Composer />
      </div>
    </DeviceFrame>
  );
};
