import React from "react";
import { AbsoluteFill, interpolate, Sequence, useCurrentFrame, useVideoConfig } from "remotion";
import { computeTitleDuration, TitleCard } from "../components/TitleCard";
import {
  glass,
  HEADER_HEIGHT,
  IMessageBubble,
  IMessageHeader,
  IMessageTyping,
  IMSG,
  IPHONE,
  StatusBar,
} from "../eve-kit/imessage";
import { BUBBLE_FROM, flex, Pop, typedText, typingFrames } from "../eve-kit/motion";
import { canvas, gray, grayAlpha } from "../theme/colors";
import { fontSans } from "../theme/fonts";
import { swiftOut } from "../theme/motion";
import { defaultTokens } from "../tokens";

// The eve support agent template (vercel/eve#7368) in one iMessage thread,
// with narration beside the phone naming what each exchange shows: the agent
// links the customer to their orders, forwards a carrier update it subscribed
// to, cancels an order only because it hasn't shipped, and escalates to a
// person whose reply goes out verbatim (pankow 2026-12-05).
//
// Copy follows the template's instructions, tools, and Fieldmade demo data
// (agent/lib/demo-store.ts): Maya Lin, FM-1042 (Canvas Duffel Bag, delayed
// in transit), FM-1055 (Enamel Camp Mug Set, processing, $48.00). People,
// orders, and the store are fictional.
//
// Narration sits beside the phone instead of on statement cards between
// beats, so the conversation reads as one continuous thread. It hard-cuts per
// beat; the close is the standard statement card.

// --- Script --------------------------------------------------------------

type Line =
  | { kind: "sent"; text: string }
  | { kind: "recv"; text: string; typing?: boolean }
  | { kind: "divider"; text: string };

/**
 * Narration is one solid-white statement, broken by hand at the phrase into
 * rows so each row can mask-reveal on its own. A beat without narration
 * leaves the phone alone on the frame.
 */
type Beat = { narration?: string[]; lines: Line[] };

const BEATS: Beat[] = [
  {
    // Opens on the phone alone, centered and zoomed in, so the first
    // exchange reads at thumbnail size.
    lines: [
      { kind: "sent", text: "Hey, where's my order?" },
      {
        kind: "recv",
        text: "Hi Maya! Your Canvas Duffel Bag (FM-1042) is on hold at the UPS hub in Chicago, due in 2 business days. I'll text you the moment it moves.",
      },
    ],
  },
  {
    narration: ["Forward order updates", "as they happen"],
    lines: [
      { kind: "divider", text: "Today 4:12 PM" },
      {
        kind: "recv",
        text: "Good news: your duffel bag was just delivered to your front porch.",
        typing: false,
      },
    ],
  },
  {
    narration: ["Handle order actions", "based on store policy"],
    lines: [
      { kind: "sent", text: "Can I still cancel the mugs I ordered this morning?" },
      {
        kind: "recv",
        text: "Yes, FM-1055 hasn't shipped yet, so it's cancelled. Your $48.00 hold is released in 3–5 business days.",
      },
    ],
  },
  {
    narration: ["Escalate to human", "support when necessary"],
    lines: [
      { kind: "sent", text: "Oh no, the duffel's strap is torn" },
      {
        kind: "recv",
        text: "Sorry, Maya! I've opened ticket SUP-1042, and a specialist will reply right here.",
      },
      { kind: "divider", text: "Today 4:31 PM" },
      { kind: "recv", text: "Hi Maya, Priya here. A new strap ships today, on us." },
      { kind: "sent", text: "Amazing, thank you Priya!" },
    ],
  },
];

const CLOSE_TITLE = "Own your intelligence.";
const CLOSE_SUBTITLE = "Deploy the customer support agent template using eve";

// --- Timing (frames @30fps; every beat length derives from these) --------

const TYPE_DELAY = 10;
/** Last keystroke to send. */
const SEND_GAP = 8;
/** The eve homepage demo's stage delays: 700ms to the typing bubble, 1400ms to the answer. */
const TYPING_DELAY = 21;
const ANSWER_DELAY = 42;
/** A proactive message lands without a typing bubble, shortly after its timestamp. */
const DIVIDER_LEAD = 20;
/**
 * Chat replies are skimmed while the narration carries the beat, so they
 * read faster than a statement: a floor plus a per-character rate.
 */
const READ_MIN = 40;
const READ_PER_CHAR = 0.75;
const readChat = (text: string) => Math.max(READ_MIN, Math.ceil(text.length * READ_PER_CHAR));
const CLOSE_HOLD = 36;
/** The finished thread holds on screen before the cut to the close. */
const THREAD_END_HOLD = 50;
/** A beat stays up at least long enough to read its narration, at the statement reading rate. */
const NARRATION_READ_PER_CHAR = 1.3;
const NARRATION_READ_BUFFER = 30;
const narrationFloor = (beat: Beat) =>
  beat.narration
    ? Math.ceil(beat.narration.join(" ").length * NARRATION_READ_PER_CHAR) + NARRATION_READ_BUFFER
    : 0;
/**
 * After the opening exchange the phone slides from center to the right to
 * make room for the narration (directed, over the skill's hard-cut default),
 * swift-out. Nothing lands in the thread until it has settled.
 */
const SLIDE = 24;
/** Thumbnail-scale opening: the phone zoomed in, centered, its composer near the frame's bottom edge. */
const OPEN_SCALE = 2;
const OPEN_BOTTOM_MARGIN = 28;

type Timed = Line & { at: number; typingAt?: number; typeStart?: number };

/** Every line on one clock: when it lands, and when its typing (draft or bubble) starts. */
const computeThread = () => {
  let cursor = 0;
  const beats = BEATS.map((beat, b) => {
    const start = cursor;
    // The slide into the side-by-side layout opens the second beat.
    if (b === 1) cursor += SLIDE;
    const lines: Timed[] = beat.lines.map((line) => {
      if (line.kind === "sent") {
        const typeStart = cursor + TYPE_DELAY;
        const at = Math.ceil(typeStart + typingFrames(line.text) + SEND_GAP);
        cursor = at;
        return { ...line, at, typeStart };
      }
      if (line.kind === "divider") {
        const at = cursor + DIVIDER_LEAD;
        cursor = at;
        return { ...line, at };
      }
      if (line.typing === false) {
        const at = cursor;
        cursor = at + readChat(line.text);
        return { ...line, at };
      }
      const typingAt = cursor + TYPING_DELAY;
      const at = typingAt + ANSWER_DELAY;
      cursor = at + readChat(line.text);
      return { ...line, at, typingAt };
    });
    cursor = Math.max(cursor, start + narrationFloor(beat));
    return { ...beat, start, lines };
  });
  return { beats, end: cursor + THREAD_END_HOLD };
};

export const computeTotalDuration = () =>
  computeThread().end + computeTitleDuration(CLOSE_TITLE, CLOSE_SUBTITLE) + CLOSE_HOLD;

// --- Layout --------------------------------------------------------------

/** The phone fills the frame's height inside a 64px margin, at the iPhone's real aspect. */
const MARGIN_Y = 64;
const ZOOM = (1080 - MARGIN_Y * 2) / IPHONE.height;
const SIDE = 170;
const NARRATION_SIZE = 76;

/**
 * The composer, wrapping like iOS: a long draft grows the field upward line
 * by line instead of running off its right edge, and the thread above moves
 * up with it. Same glass "+" button and field as the kit's IMessageInput.
 */
const Composer: React.FC<{ draft?: string }> = ({ draft }) => (
  <div style={flex({ flexShrink: 0, alignItems: "flex-end", gap: 8, padding: "6px 12px 18px" })}>
    <div
      style={flex({
        ...glass,
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      })}
    >
      <svg
        width={14}
        height={14}
        viewBox="0 0 24 24"
        fill="none"
        stroke="white"
        strokeWidth={2.2}
        strokeLinecap="round"
      >
        <path d="M12 5v14M5 12h14" />
      </svg>
    </div>
    <div
      style={flex({
        ...glass,
        flex: 1,
        minHeight: 32,
        alignItems: "flex-end",
        borderRadius: 16,
        padding: "4px 4px 4px 12px",
        color: draft ? "white" : IMSG.muted,
      })}
    >
      <div
        style={{
          flex: 1,
          minWidth: 0,
          padding: "2.5px 0",
          whiteSpace: "normal",
          overflowWrap: "anywhere",
        }}
      >
        {draft || "iMessage"}
      </div>
      {draft ? (
        <div
          style={flex({
            width: 24,
            height: 24,
            flexShrink: 0,
            borderRadius: 12,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: IMSG.sent,
          })}
        >
          <svg
            width={12}
            height={12}
            viewBox="0 0 24 24"
            fill="none"
            stroke="white"
            strokeWidth={3}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 19V5M5 12l7-7 7 7" />
          </svg>
        </div>
      ) : (
        <svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke={IMSG.muted}
          strokeWidth={2}
          strokeLinecap="round"
          style={{ marginRight: 6, marginBottom: 3 }}
        >
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </svg>
      )}
    </div>
  </div>
);

const Column: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={flex({ flexDirection: "column" })}>{children}</div>
);

const Phone: React.FC<{ frame: number }> = ({ frame }) => {
  const { beats } = computeThread();
  const lines = beats.flatMap((b) => b.lines);
  const drafting = lines.find(
    (l) => l.typeStart !== undefined && frame >= l.typeStart && frame < l.at,
  );
  const typing = lines.some((l) => l.typingAt !== undefined && frame >= l.typingAt && frame < l.at);
  const landed = lines.filter((l) => frame >= l.at);
  const kindOf = (l: Timed | undefined) => (l && l.kind !== "divider" ? l.kind : undefined);
  return (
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
        <div
          style={flex({
            position: "relative",
            flex: 1,
            minHeight: 0,
            flexDirection: "column",
            fontSize: 14,
            lineHeight: "19px",
          })}
        >
          <div
            style={flex({
              flex: 1,
              minHeight: 0,
              flexDirection: "column",
              justifyContent: "flex-end",
              gap: 7,
              padding: `${HEADER_HEIGHT}px 16px 6px`,
              overflow: "hidden",
            })}
          >
            {lines.map((line, i) => {
              if (line.kind === "divider") {
                return (
                  <Pop key={i} frame={frame} at={line.at}>
                    <div
                      style={{
                        textAlign: "center",
                        margin: "6px 0 2px",
                        fontSize: 11,
                        color: IMSG.muted,
                      }}
                    >
                      {line.text}
                    </div>
                  </Pop>
                );
              }
              const sent = line.kind === "sent";
              // A tail only on the last bubble of a run from the same sender (among landed lines).
              const next = landed[landed.indexOf(line) + 1];
              return (
                <Pop
                  key={i}
                  frame={frame}
                  at={line.at}
                  scaleFrom={BUBBLE_FROM}
                  origin={sent ? "bottom right" : "bottom left"}
                >
                  <Column>
                    <IMessageBubble sent={sent} tail={kindOf(next) !== line.kind}>
                      {line.text}
                    </IMessageBubble>
                  </Column>
                </Pop>
              );
            })}
            {typing ? (
              <Column>
                <IMessageTyping frame={frame} />
              </Column>
            ) : null}
          </div>
          <IMessageHeader name="Fieldmade" />
          <StatusBar />
          <Composer
            draft={drafting ? typedText(drafting.text, frame, drafting.typeStart!) : undefined}
          />
        </div>
      </div>
    </div>
  );
};

/**
 * The statement cards' reveal: word by word, each word hard-appearing on its
 * frame at the shared word stagger (TitleCard), rows read in order. Hidden
 * words keep their space so nothing reflows as the line fills in.
 */
const WORD_STAGGER = defaultTokens.titleCard.wordStagger;
const NARRATION_LINE = Math.round(NARRATION_SIZE * 1.15);

const Narration: React.FC<{ rows: string[]; frame: number }> = ({ rows, frame }) => {
  let word = 0;
  return (
    <div
      style={flex({
        flexDirection: "column",
        width: 1000,
        fontFamily: fontSans,
        fontSize: NARRATION_SIZE,
        lineHeight: `${NARRATION_LINE}px`,
        fontWeight: 500,
        letterSpacing: "-0.02em",
        color: gray[1000],
      })}
    >
      {rows.map((row) => (
        <div key={row} style={{ whiteSpace: "nowrap" }}>
          {row.split(" ").map((w, i, words) => {
            const at = word++ * WORD_STAGGER;
            return (
              <span key={i} style={{ visibility: frame >= at ? "visible" : "hidden" }}>
                {w}
                {i < words.length - 1 ? " " : ""}
              </span>
            );
          })}
        </div>
      ))}
    </div>
  );
};

const PHONE_W = IPHONE.width * ZOOM;
const PHONE_H = IPHONE.height * ZOOM;

const ThreadBeat: React.FC = () => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const { beats } = computeThread();
  const current = [...beats].reverse().find((b) => frame >= b.start) ?? beats[0];
  const slideStart = beats[1].start;
  // Each beat's narration reveals at its start; the first one waits for the phone to settle.
  const narrationAt = current === beats[1] ? slideStart + SLIDE : current.start;
  const p = interpolate(frame, [slideStart, slideStart + SLIDE], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: swiftOut,
  });
  // Phone center and scale: centered and zoomed in → right-aligned at rest.
  const open = {
    x: width / 2,
    y: height - OPEN_BOTTOM_MARGIN - (PHONE_H * OPEN_SCALE) / 2,
    scale: OPEN_SCALE,
  };
  const rest = { x: width - SIDE - PHONE_W / 2, y: height / 2, scale: 1 };
  const x = open.x + (rest.x - open.x) * p;
  const y = open.y + (rest.y - open.y) * p;
  const scale = open.scale + (rest.scale - open.scale) * p;
  return (
    <AbsoluteFill style={{ background: canvas }}>
      {/* Narration hard-appears once the phone has settled. */}
      {current.narration && frame >= narrationAt ? (
        <div
          key={narrationAt}
          style={flex({
            position: "absolute",
            left: SIDE,
            top: 0,
            bottom: 0,
            alignItems: "center",
          })}
        >
          <Narration rows={current.narration} frame={frame - narrationAt} />
        </div>
      ) : null}
      <div
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          transform: `translate(${Math.round(x - PHONE_W / 2)}px, ${Math.round(y - PHONE_H / 2)}px) scale(${scale}) translateZ(0)`,
          transformOrigin: "center",
        }}
      >
        <Phone frame={frame} />
      </div>
    </AbsoluteFill>
  );
};

/** One iMessage thread with narration per capability → closing statement with the eve mark. */
export const EveSupportAgent: React.FC = () => {
  const thread = computeThread();
  return (
    <AbsoluteFill style={{ background: canvas }}>
      <Sequence durationInFrames={thread.end}>
        <ThreadBeat />
      </Sequence>
      <Sequence from={thread.end}>
        <TitleCard title={CLOSE_TITLE} subtitle={CLOSE_SUBTITLE} />
      </Sequence>
    </AbsoluteFill>
  );
};
