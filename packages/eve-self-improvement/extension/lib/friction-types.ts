import type { SessionAuthContext, ConversationContext } from "eve/context";
import type { Window } from "./types.js";

export const issues = {
  redundant_dm_redirect: "Asked to move to a direct message while already in one",
  false_delivery: "Claimed a file was delivered after delivery failed",
  asked_again: "Asked again for information already supplied",
  wrong_scope: "Used a different scope than requested",
  wrong_format: "Returned a different format than requested",
  false_refusal: "Refused a supported request",
} as const;
export const issueCodes = Object.keys(issues) as FrictionIssue[];
export const symptoms = [
  "repeat_request",
  "correction",
  "missing_result",
  "unexpected_stop",
] as const;
export const stages = ["clarification", "lookup", "action", "delivery", "handoff"] as const;

/** Fixed, content-free categories. Unknown categories never enter storage. */
export type FrictionIssue = keyof typeof issues;
/** An exploratory pattern, not a confirmed issue or an instruction to change code. */
export type FrictionPattern = `${(typeof symptoms)[number]}:${(typeof stages)[number]}`;
/** Trusted host policy for in-session classification and restricted weekly reporting. */
export interface FrictionOptions {
  /** Require affirmative enrollment for this authenticated person before inspecting any text. */
  include: (caller: SessionAuthContext, conversation: ConversationContext) => boolean;
  /** Additional report authorization, checked after the normal status policy in a private conversation. */
  authorize: (caller: SessionAuthContext) => boolean | Promise<boolean>;
  /** Local synchronous detector. Do not log, persist or forward the reply. Return only fixed codes. */
  classify?: (facts: {
    reply: string;
    direct: boolean;
  }) => { issue?: FrictionIssue; pattern?: FrictionPattern } | undefined;
  /** Optional exact name of a file tool whose definitive failure returns `{ success: false }`. */
  fileTool?: string;
  /** Allow these released issue counts into ordinary cycles, including shared reports and proposals. Off by default. */
  shareWithCycles?: FrictionIssue[];
}
/** A fixed, completed UTC week. Counts describe measured accounts, never calls or sessions. */
export type FrictionReport = { window: Window } & (
  | { status: "withheld" | "unavailable" }
  | {
      status: "ready";
      people: number;
      top: { issue: FrictionIssue; label: string; people: number; percent: number }[];
      unlinked: { issue: FrictionIssue; label: string; people: number; percent: number }[];
      discovery: { pattern: FrictionPattern; people: number }[];
    }
);
