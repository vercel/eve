import { Attachment, DeviceFrame, StatusBar, systemFont } from "./shared";
import type { ChatConversation, ChatLine, ChatMockupProps } from "./types";

/** A mobile mail app in dark mode. */
const MAIL = {
  screen: "#000000",
  card: "#1c1c1e",
  text: "#f2f2f7",
  muted: "#8e8e93",
  accent: "#0a84ff",
  rule: "rgba(255,255,255,0.1)",
};

interface Email {
  from: "customer" | "agent";
  sender: string;
  time: string;
  paragraphs: string[];
  attachments: Array<"photo" | "label">;
}

/** Groups consecutive lines from one sender into one email, timed by the last divider. */
const emailsOf = ({ business, customer, lines }: ChatConversation): Email[] => {
  const emails: Email[] = [];
  let time = "9:41 AM";
  let previous: ChatLine | undefined;
  for (const line of lines) {
    if ("divider" in line) {
      time = line.divider.match(/\d{1,2}:\d{2}\s?[AP]M/i)?.[0] ?? time;
      previous = line;
      continue;
    }
    const author = "author" in line ? line.author : undefined;
    const sender =
      line.from === "customer"
        ? customer.name
        : author
          ? `${author} at ${business}`
          : `${business} Support`;
    const last = emails.at(-1);
    const continues =
      last !== undefined &&
      previous !== undefined &&
      !("divider" in previous) &&
      last.sender === sender;
    const email: Email = continues
      ? last
      : { from: line.from, sender, time, paragraphs: [], attachments: [] };
    if ("text" in line) email.paragraphs.push(line.text);
    else email.attachments.push(line.attachment);
    if (!continues) emails.push(email);
    previous = line;
  }
  return emails;
};

const EmailCard = ({
  email,
  conversation,
  logo,
}: {
  email: Email;
  conversation: ChatConversation;
  logo: ChatMockupProps["logo"];
}) => (
  <div
    style={{
      display: "flex",
      flexDirection: "column",
      gap: 8,
      padding: "12px 14px",
      borderRadius: 14,
      background: MAIL.card,
      color: MAIL.text,
    }}
  >
    <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
      {logo && email.from === "agent" ? (
        <span style={{ display: "flex", flexShrink: 0 }}>
          {logo({ size: 28, shape: "circle" })}
        </span>
      ) : (
        <span
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 28,
            height: 28,
            borderRadius: 14,
            flexShrink: 0,
            background:
              email.from === "customer"
                ? "#5e5ce6"
                : "linear-gradient(to bottom, #a6abb8, #858994)",
            color: "white",
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          {email.sender[0]}
        </span>
      )}
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        <span style={{ fontSize: 13, fontWeight: 600, lineHeight: "17px" }}>{email.sender}</span>
        <span style={{ fontSize: 11.5, color: MAIL.muted, lineHeight: "15px" }}>
          to {email.from === "customer" ? `${conversation.business} Support` : "me"}
        </span>
      </span>
      <span style={{ alignSelf: "flex-start", fontSize: 11.5, color: MAIL.muted }}>
        {email.time}
      </span>
    </div>
    {email.paragraphs.map((paragraph) => (
      <p key={paragraph} style={{ margin: 0, fontSize: 13, lineHeight: "18px" }}>
        {paragraph}
      </p>
    ))}
    {email.attachments.map((attachment) => (
      <span
        key={attachment}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: 6,
          borderRadius: 10,
          border: `1px solid ${MAIL.rule}`,
          fontSize: 12,
          color: MAIL.muted,
        }}
      >
        <span style={{ width: 36, height: 44, borderRadius: 6, overflow: "hidden", flexShrink: 0 }}>
          <span style={{ display: "block", transform: "scale(0.24)", transformOrigin: "top left" }}>
            <Attachment kind={attachment} />
          </span>
        </span>
        {attachment === "label" ? "return-label.pdf" : "IMG_2041.jpg"}
      </span>
    ))}
  </div>
);

const Thread = ({
  conversation,
  logo,
}: {
  conversation: ChatConversation;
  logo: ChatMockupProps["logo"];
}) =>
  emailsOf(conversation).map((email, index) => (
    <EmailCard conversation={conversation} email={email} key={index} logo={logo} />
  ));

/** An email thread with the business, as the customer sees it in a mail app. */
export const EmailMockup = ({ conversation, logo, variant = "device" }: ChatMockupProps) => {
  if (variant === "thread") {
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 8,
          padding: 12,
          borderRadius: 24,
          background: MAIL.screen,
          fontFamily: systemFont,
        }}
      >
        <Thread conversation={conversation} logo={logo} />
      </div>
    );
  }
  return (
    <DeviceFrame background={MAIL.screen}>
      <StatusBar />
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "46px 14px 6px",
          color: MAIL.accent,
          fontSize: 14,
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: 3 }}>
          <svg fill="none" height={14} viewBox="0 0 7 12" width={9}>
            <path
              d="M6 1 1 6l5 5"
              stroke={MAIL.accent}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.8}
            />
          </svg>
          Inbox
        </span>
        <span style={{ display: "flex", gap: 14 }}>
          <svg
            fill="none"
            height={18}
            stroke={MAIL.accent}
            strokeWidth={1.8}
            viewBox="0 0 24 24"
            width={18}
          >
            <path d="M4 7h16M6 7v12h12V7M9 7V4h6v3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <svg
            fill="none"
            height={18}
            stroke={MAIL.accent}
            strokeWidth={1.8}
            viewBox="0 0 24 24"
            width={18}
          >
            <path
              d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 6 6v3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </div>
      <div
        style={{
          padding: "4px 16px 10px",
          color: MAIL.text,
          fontSize: 17,
          fontWeight: 700,
          lineHeight: "22px",
        }}
      >
        {conversation.subject ?? `Your ${conversation.business} order`}
      </div>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          justifyContent: "flex-end",
          gap: 8,
          padding: "0 10px 24px",
          maskImage: "linear-gradient(to bottom, transparent, black 28px)",
          overflow: "hidden",
        }}
      >
        <Thread conversation={conversation} logo={logo} />
      </div>
    </DeviceFrame>
  );
};
