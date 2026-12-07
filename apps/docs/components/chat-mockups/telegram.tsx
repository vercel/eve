import type { ReactNode } from "react";
import { Attachment, DeviceFrame, endsRun, StatusBar, ThreadFrame } from "./shared";
import type { ChatLine, ChatMockupProps } from "./types";

/** Telegram for iOS with the Night theme. */
const TG = {
  screen: "#0e1621",
  bar: "#17212b",
  sent: "#2b5278",
  received: "#182533",
  accent: "#5eb5f7",
  muted: "#6d7f8f",
  sentMeta: "#7da8d3",
};

const HEADER_HEIGHT = 92;
const COMPOSER_HEIGHT = 58;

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
      color: sent ? TG.sentMeta : TG.muted,
      whiteSpace: "nowrap",
    }}
  >
    {time}
    {sent ? <ReadTicks color={TG.sentMeta} /> : null}
  </span>
);

const Bubble = ({
  sent,
  tail,
  time,
  children,
}: {
  sent: boolean;
  tail: boolean;
  time: string;
  children: ReactNode;
}) => (
  <div
    style={{
      alignSelf: sent ? "flex-end" : "flex-start",
      maxWidth: "80%",
      padding: "6px 10px 7px",
      borderRadius: 16,
      [sent ? "borderBottomRightRadius" : "borderBottomLeftRadius"]: tail ? 4 : 16,
      background: sent ? TG.sent : TG.received,
      color: "white",
      display: "flex",
      flexWrap: "wrap",
      alignItems: "flex-end",
      justifyContent: "flex-end",
    }}
  >
    <span>{children}</span>
    <Meta sent={sent} time={time} />
  </div>
);

const Lines = ({ lines }: { lines: ChatLine[] }) => {
  const times = timesOf(lines);
  return lines.map((line, index) => {
    if ("divider" in line) {
      return (
        <div
          key={index}
          style={{
            alignSelf: "center",
            margin: "6px 0 2px",
            padding: "2px 9px",
            borderRadius: 10,
            background: "rgba(0,0,0,0.35)",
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
      return (
        <Attachment
          key={index}
          kind={line.attachment}
          style={{ alignSelf: sent ? "flex-end" : "flex-start", borderRadius: 14 }}
        />
      );
    }
    return (
      <Bubble key={index} sent={sent} tail={endsRun(lines, index)} time={times[index] ?? ""}>
        {line.text}
      </Bubble>
    );
  });
};

const Header = ({ name, logo }: { name: string; logo: ChatMockupProps["logo"] }) => (
  <div
    style={{
      position: "absolute",
      inset: "0 0 auto 0",
      height: HEADER_HEIGHT,
      display: "flex",
      alignItems: "flex-end",
      gap: 8,
      padding: "0 12px 10px",
      background: TG.bar,
      color: "white",
      zIndex: 2,
    }}
  >
    <span
      style={{
        display: "flex",
        alignItems: "center",
        gap: 2,
        color: TG.accent,
        fontSize: 14,
        width: 60,
      }}
    >
      <svg fill="none" height={14} viewBox="0 0 7 12" width={9}>
        <path
          d="M6 1 1 6l5 5"
          stroke={TG.accent}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.8}
        />
      </svg>
      Chats
    </span>
    <span style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center" }}>
      <span style={{ fontSize: 14, fontWeight: 600, lineHeight: "18px" }}>{name}</span>
      <span style={{ fontSize: 11.5, color: TG.muted, lineHeight: "15px" }}>bot</span>
    </span>
    <span style={{ display: "flex", justifyContent: "flex-end", width: 60 }}>
      {logo ? (
        logo({ size: 32, shape: "circle" })
      ) : (
        <span
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 32,
            height: 32,
            borderRadius: 16,
            background: "linear-gradient(to bottom, #72d5fd, #2a9ef1)",
            fontSize: 14,
            fontWeight: 600,
          }}
        >
          {name[0]}
        </span>
      )}
    </span>
  </div>
);

const Composer = () => (
  <div
    style={{
      position: "absolute",
      inset: "auto 0 0 0",
      height: COMPOSER_HEIGHT,
      display: "flex",
      alignItems: "flex-start",
      gap: 10,
      padding: "8px 12px 0",
      background: TG.bar,
      zIndex: 2,
    }}
  >
    <svg
      fill="none"
      height={22}
      stroke={TG.muted}
      strokeLinecap="round"
      strokeWidth={1.8}
      viewBox="0 0 24 24"
      width={22}
    >
      <path d="m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.3 3.3 0 0 1 4.7 4.7L10.2 17a1.7 1.7 0 0 1-2.4-2.4L15.5 7" />
    </svg>
    <div
      style={{
        flex: 1,
        height: 32,
        display: "flex",
        alignItems: "center",
        padding: "0 12px",
        borderRadius: 16,
        border: "1px solid rgba(255,255,255,0.08)",
        background: TG.screen,
        color: TG.muted,
        fontSize: 14,
      }}
    >
      Message
    </div>
    <svg
      fill="none"
      height={22}
      stroke={TG.muted}
      strokeLinecap="round"
      strokeWidth={1.8}
      viewBox="0 0 24 24"
      width={22}
    >
      <rect height="11" rx="3" width="6" x="9" y="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </svg>
  </div>
);

/** A Telegram chat with the business's bot, as the customer sees it. */
export const TelegramMockup = ({ conversation, logo, variant = "device" }: ChatMockupProps) => {
  if (variant === "thread") {
    return (
      <ThreadFrame background={TG.screen}>
        <Lines lines={conversation.lines} />
      </ThreadFrame>
    );
  }
  return (
    <DeviceFrame background={TG.screen}>
      <div style={{ position: "relative", flex: 1, fontSize: 14, lineHeight: "19px" }}>
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            justifyContent: "flex-end",
            gap: 6,
            padding: `${HEADER_HEIGHT + 8}px 10px ${COMPOSER_HEIGHT + 8}px`,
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
