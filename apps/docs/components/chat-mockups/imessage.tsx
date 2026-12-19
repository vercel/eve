import type { CSSProperties, ReactNode } from "react";
import { Attachment, DeviceFrame, endsRun, StatusBar, ThreadFrame } from "./shared";
import type { ChatLine, ChatMockupProps } from "./types";

/** iOS Messages in dark mode, after the eve Remotion kit's iMessage scene. */
const IMSG = {
  screen: "#000000",
  sent: "#0a84ff",
  received: "#262628",
  muted: "#8e8e93",
  glass: {
    backdropFilter: "blur(12px) saturate(1.5)",
    background: "rgba(255,255,255,0.12)",
    boxShadow:
      "0 2px 6px rgba(0,0,0,0.5), inset 0 0.5px 0 rgba(255,255,255,0.25), inset 0 0 0 0.5px rgba(255,255,255,0.08)",
  } satisfies CSSProperties,
};

const HEADER_HEIGHT = 112;
const COMPOSER_HEIGHT = 56;

const Tail = ({ color, sent }: { color: string; sent: boolean }) => {
  const corner = sent ? "borderBottomLeftRadius" : "borderBottomRightRadius";
  return (
    <>
      <span
        style={{
          position: "absolute",
          bottom: 0,
          width: 18,
          height: 18,
          background: color,
          [corner]: "14px 13px",
          left: sent ? "100%" : -6.5,
          marginLeft: sent ? -11.7 : 0,
        }}
      />
      <span
        style={{
          position: "absolute",
          bottom: 0,
          width: 23,
          height: 18,
          background: IMSG.screen,
          [corner]: 9,
          left: sent ? "100%" : -23,
        }}
      />
    </>
  );
};

const Bubble = ({
  sent,
  tail,
  children,
}: {
  sent: boolean;
  tail: boolean;
  children: ReactNode;
}) => {
  const color = sent ? IMSG.sent : IMSG.received;
  return (
    <div
      style={{
        position: "relative",
        alignSelf: sent ? "flex-end" : "flex-start",
        maxWidth: "78%",
        padding: "6px 12px",
        borderRadius: 18,
        background: color,
        color: "white",
      }}
    >
      {tail ? <Tail color={color} sent={sent} /> : null}
      <span style={{ position: "relative" }}>{children}</span>
    </div>
  );
};

const Lines = ({ lines }: { lines: ChatLine[] }) =>
  lines.map((line, index) => {
    if ("divider" in line) {
      return (
        <div
          key={index}
          style={{ alignSelf: "center", margin: "6px 0 2px", fontSize: 11, color: IMSG.muted }}
        >
          {line.divider}
        </div>
      );
    }
    const sent = line.from === "customer";
    if ("attachment" in line) {
      return (
        <Attachment
          key={index}
          background={sent ? IMSG.sent : IMSG.received}
          kind={line.attachment}
          style={{ alignSelf: sent ? "flex-end" : "flex-start", borderRadius: 18 }}
        />
      );
    }
    return (
      <Bubble key={index} sent={sent} tail={endsRun(lines, index)}>
        {line.text}
      </Bubble>
    );
  });

const Header = ({ name, logo }: { name: string; logo: ChatMockupProps["logo"] }) => (
  <>
    <div
      style={{
        position: "absolute",
        inset: "0 0 auto 0",
        height: HEADER_HEIGHT + 24,
        backdropFilter: "blur(10px)",
        background: "rgba(0,0,0,0.55)",
        maskImage: "linear-gradient(to bottom, black 62%, transparent)",
        zIndex: 1,
      }}
    />
    <div
      style={{
        ...IMSG.glass,
        position: "absolute",
        top: 52,
        left: 12,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 30,
        height: 30,
        borderRadius: 15,
        zIndex: 2,
      }}
    >
      <svg fill="none" height={13} viewBox="0 0 7 12" width={8}>
        <path
          d="M6 1 1 6l5 5"
          stroke="white"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.6}
        />
      </svg>
    </div>
    <div
      style={{
        position: "absolute",
        top: 44,
        left: 0,
        right: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        zIndex: 2,
      }}
    >
      {logo ? (
        <span
          style={{ display: "flex", borderRadius: 20, boxShadow: "0 1px 4px rgba(0,0,0,0.18)" }}
        >
          {logo({ size: 40, shape: "circle" })}
        </span>
      ) : (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 40,
            height: 40,
            borderRadius: 20,
            background: "linear-gradient(to bottom, #a6abb8, #858994)",
            color: "white",
            fontSize: 17,
            fontWeight: 500,
          }}
        >
          {name[0]}
        </div>
      )}
      <div
        style={{
          ...IMSG.glass,
          marginTop: -5,
          borderRadius: 9999,
          padding: "3px 10px",
          fontSize: 12,
          lineHeight: "16px",
          fontWeight: 600,
          color: "white",
        }}
      >
        {name}
        <span style={{ color: IMSG.muted, fontWeight: 400, marginLeft: 3 }}>›</span>
      </div>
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
      gap: 8,
      padding: "6px 12px 0",
      zIndex: 2,
    }}
  >
    <div
      style={{
        ...IMSG.glass,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 32,
        height: 32,
        borderRadius: 16,
        flexShrink: 0,
      }}
    >
      <svg
        fill="none"
        height={14}
        stroke="white"
        strokeLinecap="round"
        strokeWidth={2.2}
        viewBox="0 0 24 24"
        width={14}
      >
        <path d="M12 5v14M5 12h14" />
      </svg>
    </div>
    <div
      style={{
        ...IMSG.glass,
        flex: 1,
        display: "flex",
        alignItems: "center",
        minHeight: 32,
        borderRadius: 16,
        padding: "0 12px",
        color: IMSG.muted,
        fontSize: 14,
      }}
    >
      iMessage
    </div>
  </div>
);

/** An iMessage conversation with the business, as the customer sees it. */
export const IMessageMockup = ({ conversation, logo, variant = "device" }: ChatMockupProps) => {
  if (variant === "thread") {
    return (
      <ThreadFrame background={IMSG.screen}>
        <Lines lines={conversation.lines} />
      </ThreadFrame>
    );
  }
  return (
    <DeviceFrame background={IMSG.screen}>
      <div style={{ position: "relative", flex: 1, fontSize: 14, lineHeight: "19px" }}>
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            justifyContent: "flex-end",
            gap: 7,
            padding: `${HEADER_HEIGHT}px 16px ${COMPOSER_HEIGHT + 6}px`,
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
