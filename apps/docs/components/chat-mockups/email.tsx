import type { ReactNode } from "react";
import { DeviceFrame, StatusBar, systemFont } from "./shared";
import type { ChatConversation, ChatLine, ChatMockupProps } from "./types";

/** The Gmail app for iOS in dark mode, seen by the customer. */
const GMAIL = {
  screen: "#0f0f0f",
  card: "#1b1b1b",
  control: "#262626",
  controlEdge: "rgba(255,255,255,0.08)",
  text: "#e8e8e8",
  muted: "#a3a3a3",
  me: "#c5401a",
  action: "#a8d4fb",
  actionText: "#0b2e4f",
  rule: "rgba(255,255,255,0.12)",
  attachment: "#303030",
  attachmentText: "#e3e3e3",
  attachmentType: "#c3c6c4",
  fileBadge: "#de5347",
};

const ATTACHMENTS = {
  label: { name: "return-label.pdf", type: "PDF" },
  photo: { name: "IMG_2041.jpg", type: "Image" },
} as const;

/** Gmail's file-type badge: a small red square with PDF or a picture glyph. */
const FileBadge = ({ kind }: { kind: "photo" | "label" }) => (
  <span
    style={{
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      width: 13,
      height: 13,
      borderRadius: 2,
      background: GMAIL.fileBadge,
      color: "white",
      fontSize: 5,
      fontWeight: 800,
      letterSpacing: -0.2,
    }}
  >
    {kind === "label" ? (
      "PDF"
    ) : (
      <svg height={8} viewBox="0 0 10 8" width={10}>
        <path d="M0 8 3.2 3.5 5.4 6.2 7 4.4 10 8Z" fill="white" />
        <circle cx="7.6" cy="1.6" fill="white" r="1.2" />
      </svg>
    )}
  </span>
);

/** An attachment as Gmail for iOS shows it: a gray card with the file name and its type. */
const AttachmentCard = ({ kind }: { kind: "photo" | "label" }) => (
  <span
    style={{
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
      width: 108,
      height: 72,
      padding: "9px 10px 10px",
      borderRadius: 8,
      background: GMAIL.attachment,
    }}
  >
    <span style={{ fontSize: 12, lineHeight: "16px", color: GMAIL.attachmentText }}>
      {ATTACHMENTS[kind].name}
    </span>
    <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <FileBadge kind={kind} />
      <span style={{ fontSize: 11.5, color: GMAIL.attachmentType }}>{ATTACHMENTS[kind].type}</span>
    </span>
  </span>
);

interface Email {
  from: "customer" | "agent";
  sender: string;
  time: string;
  paragraphs: string[];
  attachments: Array<"photo" | "label">;
}

/** Groups consecutive lines from one sender into one email, timed by the last divider. */
const emailsOf = ({ business, lines }: ChatConversation): Email[] => {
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
    const sender = line.from === "customer" ? "me" : (author ?? business);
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

const Icon = ({ children, size = 16 }: { children: ReactNode; size?: number }) => (
  <svg
    aria-hidden
    fill="none"
    height={size}
    stroke={GMAIL.text}
    strokeLinecap="round"
    strokeLinejoin="round"
    strokeWidth={1.8}
    viewBox="0 0 24 24"
    width={size}
  >
    {children}
  </svg>
);

const ReplyIcon = ({ size }: { size?: number }) => (
  <Icon size={size}>
    <path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 6 6v3" />
  </Icon>
);

const MoreIcon = () => (
  <svg aria-hidden fill={GMAIL.text} height={14} viewBox="0 0 24 24" width={14}>
    <circle cx="5" cy="12" r="2" />
    <circle cx="12" cy="12" r="2" />
    <circle cx="19" cy="12" r="2" />
  </svg>
);

const Avatar = ({
  email,
  customer,
  logo,
}: {
  email: Email;
  customer: string;
  logo: ChatMockupProps["logo"];
}) =>
  logo && email.from === "agent" ? (
    <span style={{ display: "flex", flexShrink: 0 }}>{logo({ size: 30, shape: "circle" })}</span>
  ) : (
    <span
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 30,
        height: 30,
        borderRadius: 15,
        flexShrink: 0,
        background: email.from === "customer" ? GMAIL.me : "#5c6bc0",
        color: "white",
        fontSize: 15,
      }}
    >
      {(email.from === "customer" ? customer : email.sender)[0]}
    </span>
  );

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
      gap: 10,
      padding: "14px 12px 12px",
      borderRadius: 10,
      background: GMAIL.card,
      color: GMAIL.text,
    }}
  >
    <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
      <Avatar customer={conversation.customer.name} email={email} logo={logo} />
      <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        <span
          style={{
            display: "flex",
            alignItems: "baseline",
            gap: 6,
            lineHeight: "17px",
            overflow: "hidden",
          }}
        >
          <span
            style={{
              fontSize: 14,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {email.sender}
          </span>
          <span style={{ fontSize: 11.5, color: GMAIL.muted, whiteSpace: "nowrap" }}>
            {email.time}
          </span>
        </span>
        <span
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            fontSize: 11.5,
            color: GMAIL.muted,
            lineHeight: "15px",
          }}
        >
          {`to ${email.from === "customer" ? conversation.business : "me"}`}
          <svg fill="none" height={6} viewBox="0 0 10 6" width={9}>
            <path
              d="M1 1l4 4 4-4"
              stroke={GMAIL.muted}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.4}
            />
          </svg>
        </span>
      </span>
      <span
        style={{ display: "flex", alignItems: "center", gap: 12, paddingTop: 3, marginLeft: 4 }}
      >
        <ReplyIcon size={15} />
        <MoreIcon />
      </span>
    </div>
    {email.paragraphs.map((paragraph) => (
      <p key={paragraph} style={{ margin: 0, fontSize: 14, lineHeight: "19px" }}>
        {paragraph}
      </p>
    ))}
    {email.attachments.length > 0 ? (
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {email.attachments.map((attachment) => (
          <AttachmentCard key={attachment} kind={attachment} />
        ))}
      </div>
    ) : null}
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

const control = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  height: 34,
  background: GMAIL.control,
  boxShadow: `inset 0 0 0 1px ${GMAIL.controlEdge}`,
} as const;

const Toolbar = () => (
  <div
    style={{
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      padding: "44px 12px 8px",
    }}
  >
    <span style={{ ...control, width: 34, borderRadius: 17 }}>
      <Icon>
        <path d="M15 5l-7 7 7 7" />
      </Icon>
    </span>
    <span style={{ ...control, gap: 18, padding: "0 16px", borderRadius: 17 }}>
      <Icon>
        <rect height="5" rx="1" width="18" x="3" y="4" />
        <path d="M5 9v10h14V9M12 12v5M9.5 14.5 12 17l2.5-2.5" />
      </Icon>
      <Icon>
        <path d="M4 7h16M6 7v12h12V7M9 7V4h6v3M10 11v5M14 11v5" />
      </Icon>
      <Icon>
        <rect height="14" rx="2" width="18" x="3" y="5" />
        <path d="m3 7 9 6 9-6" />
      </Icon>
      <MoreIcon />
    </span>
  </div>
);

const Actions = () => (
  <div
    style={{
      position: "absolute",
      inset: "auto 0 0 0",
      display: "flex",
      alignItems: "center",
      gap: 6,
      padding: "10px 10px 22px",
      background: `linear-gradient(to bottom, transparent, ${GMAIL.screen} 30%)`,
    }}
  >
    {["Reply", "Forward"].map((label) => (
      <span
        key={label}
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          height: 34,
          borderRadius: 17,
          background: GMAIL.action,
          color: GMAIL.actionText,
          fontSize: 13.5,
        }}
      >
        <svg
          aria-hidden
          fill="none"
          height={14}
          stroke={GMAIL.actionText}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          style={{ transform: label === "Forward" ? "scaleX(-1)" : undefined }}
          viewBox="0 0 24 24"
          width={14}
        >
          <path d="M9 14 4 9l5-5M4 9h10a6 6 0 0 1 6 6v3" />
        </svg>
        {label}
      </span>
    ))}
    <span
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 34,
        height: 34,
        borderRadius: 17,
        background: GMAIL.action,
      }}
    >
      <svg
        aria-hidden
        fill="none"
        height={16}
        stroke={GMAIL.actionText}
        strokeLinecap="round"
        strokeWidth={2}
        viewBox="0 0 24 24"
        width={16}
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M8.5 14.5a4.5 4.5 0 0 0 7 0M9 10h.01M15 10h.01" />
      </svg>
    </span>
  </div>
);

/** An email thread with the business, as the customer sees it in the Gmail app. */
export const EmailMockup = ({ conversation, logo, variant = "device" }: ChatMockupProps) => {
  if (variant === "thread") {
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 6,
          padding: 8,
          borderRadius: 24,
          background: GMAIL.screen,
          fontFamily: systemFont,
        }}
      >
        <Thread conversation={conversation} logo={logo} />
      </div>
    );
  }
  return (
    <DeviceFrame background={GMAIL.screen}>
      <StatusBar />
      <Toolbar />
      <div
        style={{
          padding: "4px 16px 8px",
          color: GMAIL.text,
          fontSize: 17,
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
          gap: 6,
          padding: "0 6px 74px",
          overflow: "hidden",
          maskImage: "linear-gradient(to bottom, transparent, black 28px)",
        }}
      >
        <Thread conversation={conversation} logo={logo} />
      </div>
      <Actions />
    </DeviceFrame>
  );
};
