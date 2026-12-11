import type { CSSProperties, ReactNode } from "react";
import { Attachment, DeviceFrame, StatusBar, ThreadFrame } from "./shared";
import type { ChatLine, ChatMockupProps } from "./types";

/** A support chat docked in the business's own site, in Geist dark colors. */
const WEB = {
  page: "#000000",
  panel: "#0a0a0a",
  border: "rgba(255,255,255,0.14)",
  sent: "#ededed",
  received: "#1f1f1f",
  text: "#ededed",
  muted: "#a1a1a1",
  skeleton: "#1a1a1a",
};

const Bubble = ({
  sent,
  author,
  children,
}: {
  sent: boolean;
  author?: string;
  children: ReactNode;
}) => (
  <div
    style={{
      alignSelf: sent ? "flex-end" : "flex-start",
      display: "flex",
      flexDirection: "column",
      alignItems: sent ? "flex-end" : "flex-start",
      gap: 3,
      maxWidth: "84%",
    }}
  >
    {author ? <span style={{ fontSize: 11, color: WEB.muted }}>{author}</span> : null}
    <div
      style={{
        padding: "7px 11px",
        borderRadius: 14,
        background: sent ? WEB.sent : WEB.received,
        color: sent ? "#0a0a0a" : WEB.text,
      }}
    >
      {children}
    </div>
  </div>
);

const Lines = ({ business, lines }: { business: string; lines: ChatLine[] }) =>
  lines.map((line, index) => {
    if ("divider" in line) {
      return (
        <div
          key={index}
          style={{ alignSelf: "center", margin: "4px 0", fontSize: 11, color: WEB.muted }}
        >
          {line.divider}
        </div>
      );
    }
    const sent = line.from === "customer";
    if ("attachment" in line) {
      const style: CSSProperties = {
        alignSelf: sent ? "flex-end" : "flex-start",
        borderRadius: 12,
      };
      if (line.attachment === "photo") {
        style.width = 120;
        style.height = 150;
      }
      return (
        <Attachment
          background={sent ? WEB.sent : WEB.received}
          key={index}
          kind={line.attachment}
          style={style}
        />
      );
    }
    const author = "author" in line && line.author ? `${line.author} · ${business}` : undefined;
    return (
      <Bubble author={author} key={index} sent={sent}>
        {line.text}
      </Bubble>
    );
  });

const SitePage = ({ business, logo }: { business: string; logo: ChatMockupProps["logo"] }) => (
  <div aria-hidden style={{ display: "flex", flexDirection: "column", gap: 10, padding: "0 16px" }}>
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        height: 34,
        padding: "0 12px",
        borderRadius: 17,
        background: WEB.skeleton,
        color: WEB.muted,
        fontSize: 12,
      }}
    >
      <svg
        fill="none"
        height={11}
        stroke={WEB.muted}
        strokeWidth={2}
        viewBox="0 0 24 24"
        width={11}
      >
        <rect height="10" rx="2" width="14" x="5" y="11" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </svg>
      {business.toLowerCase().replace(/[^a-z0-9]/g, "")}.com/orders
    </div>
    {logo ? (
      <div style={{ display: "flex", alignItems: "center", gap: 7, marginTop: 6, color: WEB.text }}>
        {logo({ size: 20, shape: "square" })}
        <span style={{ fontSize: 14, fontWeight: 700, letterSpacing: -0.2 }}>{business}</span>
      </div>
    ) : (
      <div
        style={{
          height: 14,
          width: "46%",
          borderRadius: 4,
          background: WEB.skeleton,
          marginTop: 8,
        }}
      />
    )}
    <div style={{ height: 70, borderRadius: 10, background: WEB.skeleton }} />
  </div>
);

/** A web chat widget on the business's own site, as the customer sees it. */
export const WebChatMockup = ({ conversation, logo, variant = "device" }: ChatMockupProps) => {
  if (variant === "thread") {
    return (
      <ThreadFrame background={WEB.panel}>
        <Lines business={conversation.business} lines={conversation.lines} />
      </ThreadFrame>
    );
  }
  return (
    <DeviceFrame background={WEB.page}>
      <StatusBar />
      <div style={{ paddingTop: 46 }}>
        <SitePage business={conversation.business} logo={logo} />
      </div>
      <div
        style={{
          position: "absolute",
          inset: "128px 8px 8px 8px",
          display: "flex",
          flexDirection: "column",
          borderRadius: 28,
          border: `1px solid ${WEB.border}`,
          background: WEB.panel,
          boxShadow: "0 -12px 32px rgba(0,0,0,0.6)",
          overflow: "hidden",
          color: WEB.text,
          fontSize: 13.5,
          lineHeight: "18px",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 9,
            padding: "12px 14px",
            borderBottom: `1px solid ${WEB.border}`,
          }}
        >
          {logo ? (
            logo({ size: 28, shape: "square" })
          ) : (
            <span
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 28,
                height: 28,
                borderRadius: 8,
                background: WEB.text,
                color: "#0a0a0a",
                fontSize: 13,
                fontWeight: 700,
              }}
            >
              {conversation.business[0]}
            </span>
          )}
          <span style={{ flex: 1, display: "flex", flexDirection: "column" }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>{conversation.business} Support</span>
            <span
              style={{
                display: "flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11,
                color: WEB.muted,
              }}
            >
              <span style={{ width: 6, height: 6, borderRadius: 3, background: "#45dec5" }} />
              Online
            </span>
          </span>
          <svg
            fill="none"
            height={14}
            stroke={WEB.muted}
            strokeLinecap="round"
            strokeWidth={2}
            viewBox="0 0 24 24"
            width={14}
          >
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </div>
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            justifyContent: "flex-end",
            gap: 8,
            padding: "10px 12px",
            maskImage: "linear-gradient(to bottom, transparent, black 28px)",
            overflow: "hidden",
          }}
        >
          <Lines business={conversation.business} lines={conversation.lines} />
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            margin: "0 10px 10px",
            padding: "6px 6px 6px 12px",
            borderRadius: 12,
            border: `1px solid ${WEB.border}`,
            color: WEB.muted,
          }}
        >
          <span style={{ flex: 1 }}>Ask about an order</span>
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 24,
              height: 24,
              borderRadius: 7,
              background: "rgba(255,255,255,0.1)",
            }}
          >
            <svg
              fill="none"
              height={12}
              stroke={WEB.muted}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2.5}
              viewBox="0 0 24 24"
              width={12}
            >
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </span>
        </div>
      </div>
    </DeviceFrame>
  );
};
