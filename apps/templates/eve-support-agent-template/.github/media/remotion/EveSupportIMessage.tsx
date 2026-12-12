import React from "react";
import { AbsoluteFill } from "remotion";
import {
  COMPOSER_HEIGHT,
  HEADER_HEIGHT,
  IMessageBubble,
  IMessageHeader,
  IMessageInput,
  IMSG,
  IPHONE,
  StatusBar,
} from "../eve-kit/imessage";
import { flex } from "../eve-kit/motion";
import { canvas, gray, grayAlpha } from "../theme/colors";
import { fontSans } from "../theme/fonts";

// README stills for vercel/eve apps/templates/eve-support-agent-template:
// three Fieldmade support threads in iMessage, one per template feature.
// Copy follows the template's instructions, skills, and tool messages.

type Line =
  | { sent: boolean; text: string }
  | { sent: boolean; image: "label" | "photo" }
  | { divider: string };

const PHONES: { caption: string; detail: string; thread: Line[] }[] = [
  {
    caption: "Proactive order updates",
    detail: "eve__subscribe on order.updated",
    thread: [
      { sent: true, text: "Hey, where's my order?" },
      {
        sent: false,
        text: "Hi Maya! Your Canvas Duffel Bag (FM-1042) is on hold at the UPS hub in Chicago, now due in 2 business days. I'll text you as soon as it moves.",
      },
      { divider: "Today 4:12 PM" },
      {
        sent: false,
        text: "Good news: your duffel bag was just delivered to your front porch. Anything off? Just reply here.",
      },
    ],
  },
  {
    caption: "Policy-gated actions",
    detail: "request_return, offered via defineDynamic",
    thread: [
      { sent: true, text: "The jacket I got last week doesn't fit. Can I send it back?" },
      {
        sent: false,
        text: "Yes! Return RMA-1038 is approved for the Waxed Field Jacket. Here's your prepaid UPS label. Pack it unused in the original packaging and drop it at any UPS location. Your $240.00 refund posts 5–7 days after it's scanned.",
      },
      // Sent last and still scrolling in under the composer.
      { sent: false, image: "label" },
    ],
  },
  {
    caption: "Human takeover",
    detail: "escalate_to_human, then verbatim specialist replies",
    thread: [
      { sent: true, image: "photo" },
      { sent: true, text: "My order arrived crushed" },
      {
        sent: false,
        text: "Sorry, Devon! The Archive Sample Pack (FM-1049) is final sale, but damage is an exception. I've opened SUP-1049 for a specialist.",
      },
      { divider: "Today 2:38 PM" },
      {
        sent: false,
        text: "Hi Devon, Priya here. A free replacement ships today. No need to send the damaged one back.",
      },
      { sent: true, text: "Amazing, thank you!" },
    ],
  },
];

/** A prepaid return label, drawn just well enough to read as one in a chat thumbnail. */
const ReturnLabel: React.FC = () => (
  <div
    style={flex({
      flexDirection: "column",
      gap: 6,
      width: "100%",
      height: "100%",
      padding: 10,
      backgroundColor: "#fbfaf7",
      color: "#111",
      fontSize: 7,
      lineHeight: "9px",
    })}
  >
    <div style={{ fontWeight: 700, fontSize: 9 }}>UPS GROUND · RETURN SERVICE</div>
    <div>
      SHIP TO:
      <br />
      <b>FIELDMADE RETURNS</b>
      <br />
      1200 WAREHOUSE WAY, DOCK 4
      <br />
      RENO NV 89502
    </div>
    <div style={{ height: 1, backgroundColor: "#111" }} />
    <div style={flex({ height: 44, gap: 1, alignItems: "stretch" })}>
      {Array.from({ length: 46 }, (_, i) => (
        <div
          key={i}
          style={{
            width: [1, 2, 1, 3, 1, 2][i % 6],
            backgroundColor: i % 3 === 2 ? "transparent" : "#111",
          }}
        />
      ))}
    </div>
    <div style={{ fontFamily: "monospace", fontSize: 8 }}>TRACKING #: 1Z RA1 038 90 1038 4471</div>
    <div style={{ fontWeight: 700, fontSize: 9 }}>RMA-1038 · FM-1038</div>
  </div>
);

/** The customer's photo of the damaged box: blurred, so it only needs to read as one. */
const CrushedBoxPhoto: React.FC = () => (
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

const IMAGE_SIZE = { label: { width: 150, height: 200 }, photo: { width: 150, height: 190 } };

const ImageBubble: React.FC<{ sent: boolean; image: "label" | "photo" }> = ({ sent, image }) => (
  <div
    style={{
      alignSelf: sent ? "flex-end" : "flex-start",
      flexShrink: 0,
      ...IMAGE_SIZE[image],
      marginBottom: image === "label" ? -150 : 0,
      borderRadius: 18,
      overflow: "hidden",
      boxShadow: "0 0 0 0.5px rgba(255,255,255,0.12)",
    }}
  >
    {image === "label" ? (
      // Still loading: blurred, like iMessage before the full image arrives.
      <div style={{ width: "100%", height: "100%", filter: "blur(6px)", transform: "scale(1.08)" }}>
        <ReturnLabel />
      </div>
    ) : (
      <CrushedBoxPhoto />
    )}
  </div>
);

const ZOOM = 1.45;
const GAP = 72;
export const SUPPORT_IMESSAGE_SIZE = { width: 1440, height: 1000 };

const sentOf = (line: Line | undefined) =>
  line && "sent" in line && "text" in line ? line.sent : undefined;

const Phone: React.FC<{ thread: Line[] }> = ({ thread }) => (
  <div
    style={{
      width: IPHONE.width * ZOOM,
      height: IPHONE.height * ZOOM,
      borderRadius: IPHONE.radius * ZOOM,
      boxShadow: `0 0 0 2px ${grayAlpha[400]}`,
      backgroundColor: IMSG.screen,
      overflow: "hidden",
      flexShrink: 0,
    }}
  >
    <div
      style={flex({
        flexDirection: "column",
        width: IPHONE.width,
        height: IPHONE.height,
        zoom: ZOOM,
        color: "white",
        fontFamily: fontSans,
      })}
    >
      <div style={{ position: "relative", flex: 1, fontSize: 14, lineHeight: "19px" }}>
        <div
          style={flex({
            position: "absolute",
            inset: 0,
            flexDirection: "column",
            justifyContent: "flex-end",
            gap: 7,
            padding: `${HEADER_HEIGHT}px 16px ${COMPOSER_HEIGHT + 6}px`,
            overflow: "hidden",
          })}
        >
          {thread.map((line, i) =>
            "divider" in line ? (
              <div
                key={i}
                style={{
                  alignSelf: "center",
                  margin: "6px 0 2px",
                  fontSize: 11,
                  color: IMSG.muted,
                }}
              >
                {line.divider}
              </div>
            ) : "image" in line ? (
              <ImageBubble key={i} sent={line.sent} image={line.image} />
            ) : (
              // A tail only on the last bubble of a run from the same sender.
              <IMessageBubble key={i} sent={line.sent} tail={sentOf(thread[i + 1]) !== line.sent}>
                {line.text}
              </IMessageBubble>
            ),
          )}
        </div>
        <IMessageHeader name="Fieldmade" />
        <StatusBar />
        <IMessageInput />
      </div>
    </div>
  </div>
);

export const EveSupportIMessage: React.FC = () => (
  <AbsoluteFill
    style={flex({
      flexDirection: "row",
      backgroundColor: canvas,
      alignItems: "center",
      justifyContent: "center",
      gap: GAP,
    })}
  >
    {PHONES.map((p) => (
      <div key={p.caption} style={flex({ flexDirection: "column", alignItems: "center", gap: 28 })}>
        <Phone thread={p.thread} />
        <div
          style={flex({
            flexDirection: "column",
            alignItems: "center",
            gap: 6,
            fontFamily: fontSans,
          })}
        >
          <div style={{ color: gray[1000], fontSize: 24, fontWeight: 600 }}>{p.caption}</div>
        </div>
      </div>
    ))}
  </AbsoluteFill>
);

/**
 * A cropped slice of the same iMessage thread for the README's step-by-step
 * walkthrough: just the bubbles, on the Messages screen, with rounded corners.
 */
const CROP_ZOOM = 2;
const CROP_WIDTH = 300;

const STEP_THREADS: Record<"update" | "cancel", Line[]> = {
  update: [
    {
      sent: true,
      text: "What's the status of my order? My order ID is FM-1042 for maya@example.com.",
    },
    {
      sent: false,
      text: "Thanks, Maya. Your Canvas Duffel Bag (FM-1042) is on hold at the UPS hub in Chicago, now due in 2 business days. I'll message you here as soon as it moves.",
    },
    { divider: "Today 4:12 PM" },
    {
      sent: false,
      text: "Good news: your Canvas Duffel Bag (FM-1042) was just delivered to your front porch. Anything off? Just reply here.",
    },
  ],
  cancel: [
    { sent: true, text: "Actually, can you cancel that order?" },
    {
      sent: false,
      text: "FM-1042 has already been delivered, so it can't be cancelled. You can still return it within 30 days of delivery. Want me to start a return?",
    },
  ],
};

export const STEP_CROP_SIZES = {
  update: { width: CROP_WIDTH * CROP_ZOOM, height: 424 * CROP_ZOOM },
  cancel: { width: CROP_WIDTH * CROP_ZOOM, height: 214 * CROP_ZOOM },
};

export const EveSupportIMessageCrop: React.FC<{ step: keyof typeof STEP_THREADS }> = ({ step }) => {
  const thread = STEP_THREADS[step];
  return (
    <AbsoluteFill style={{ backgroundColor: "transparent" }}>
      <div
        style={flex({
          flexDirection: "column",
          justifyContent: "flex-end",
          gap: 7,
          width: CROP_WIDTH,
          height: STEP_CROP_SIZES[step].height / CROP_ZOOM,
          zoom: CROP_ZOOM,
          padding: "16px 16px 18px",
          borderRadius: 24,
          backgroundColor: IMSG.screen,
          color: "white",
          fontFamily: fontSans,
          fontSize: 14,
          lineHeight: "19px",
          overflow: "hidden",
        })}
      >
        {thread.map((line, i) =>
          "divider" in line ? (
            <div
              key={i}
              style={{ alignSelf: "center", margin: "6px 0 2px", fontSize: 11, color: IMSG.muted }}
            >
              {line.divider}
            </div>
          ) : "image" in line ? null : (
            <IMessageBubble key={i} sent={line.sent} tail={sentOf(thread[i + 1]) !== line.sent}>
              {line.text}
            </IMessageBubble>
          ),
        )}
      </div>
    </AbsoluteFill>
  );
};
