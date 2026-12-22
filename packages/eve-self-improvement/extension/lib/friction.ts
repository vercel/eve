import type { HookContext } from "eve/hooks";
import type { ToolContext } from "eve/tools";
import { calls, deliveries, reply } from "eve/events";
import { isScheduleAuth } from "eve/schedules";
import { digest, namespace, steeredByOthers, type Config } from "./config.js";
import {
  issueCodes,
  issues,
  stages,
  symptoms,
  type FrictionIssue,
  type FrictionPattern,
  type FrictionReport,
} from "./friction-types.js";
import { awaitChunkWithSignal, ensurePseudonymKey, feedbackScope, pseudonym } from "./observe.js";
import { store } from "./store.js";
import type { Finding, Window } from "./types.js";

const DAY = 86400;
const WEEK = 7 * DAY;
const LIMIT = 50_000;
const patterns = symptoms.flatMap((symptom) =>
  stages.map((stage) => `${symptom}:${stage}` as const),
);
const buckets = ["people", ...issueCodes, ...issueCodes.map((i) => `report-${i}`), ...patterns];

function monday(at: number) {
  const daysSinceMonday = (new Date(at * 1000).getUTCDay() + 6) % 7;
  return (Math.floor(at / DAY) - daysSinceMonday) * DAY;
}

type Context = Pick<ToolContext, "session" | "conversation">;
export function privateCaller({ session, conversation }: Context) {
  const caller = session.auth.current;
  if (
    !caller ||
    caller.principalType !== "user" ||
    !caller.principalId ||
    session.parent ||
    session.schedule ||
    isScheduleAuth(caller) ||
    steeredByOthers(session.auth) ||
    conversation?.audience !== "private" ||
    conversation.environment !== "production"
  )
    return;
  const initiator = session.auth.initiator;
  if (
    initiator &&
    (caller.principalId !== initiator.principalId ||
      caller.issuer !== initiator.issuer ||
      caller.authenticator !== initiator.authenticator ||
      initiator.principalType !== "user")
  )
    return;
  if (conversation.space) {
    if (conversation.space.type !== "direct" || conversation.space.visibility !== "private") return;
  } else if (conversation.channel.kind !== "http") return;
  return caller;
}

export function enrolled(c: Config, ctx: Context) {
  const policy = c.telemetry.friction;
  if (!policy || !ctx.conversation) return;
  const caller = privateCaller(ctx);
  if (!caller) return;
  try {
    if (policy.include(caller, ctx.conversation) === true) return caller;
  } catch {
    return;
  }
}

function sameAuthor(ctx: HookContext, turnId: string) {
  const caller = ctx.session.auth.current;
  const messages = deliveries(ctx.view, { turnId });
  return (
    caller &&
    messages.length > 0 &&
    messages.every(
      ({ principal, source, reply }) =>
        !reply &&
        principal?.id === caller.principalId &&
        principal.type === caller.principalType &&
        principal.issuer === caller.issuer &&
        source &&
        "channel" in source &&
        !source.hook &&
        !source.scheduleId,
    )
  );
}

const dmRedirect =
  /^(?:please )?(?:dm me|send me a (?:dm|direct message)|(?:move|take) this to a (?:private )?(?:1:1 )?(?:slack )?dm)(?: to continue)?[.!]?$/i;
const directOnlyRefusal =
  /^i can only (?:do this|help with (?:this|that)|continue|discuss this) in a (?:private )?(?:1:1 )?(?:slack )?(?:dm|direct message)[.!]?$/i;
const attachmentClaim =
  /^(?:i(?:'ve|’ve| have)? attached (?:the|your) file|(?:your |the )?file (?:is )?attached)[.!]?$/i;

function failedDelivery(ctx: HookContext, turnId: string, name: string) {
  const uploads = calls(ctx.view, { turnId, kind: "tool", name });
  if (uploads.length !== 1 || uploads[0].state !== "completed") return false;
  const output = uploads[0].output;
  return (
    output &&
    typeof output === "object" &&
    !Array.isArray(output) &&
    "success" in output &&
    output.success === false
  );
}

function classify(c: Config, ctx: HookContext, turnId: string) {
  const policy = c.telemetry.friction;
  const result = new Set<string>();
  const state = feedbackScope.get();
  if (state.current === turnId && state.friction) {
    const { issue, pattern, answer } = state.friction;
    if (issue) {
      const linked =
        answer === "current" ||
        (state.previous &&
          sameAuthor(ctx, state.previous) &&
          reply(ctx.view, state.previous).length > 0);
      result.add(linked ? issue : `report-${issue}`);
    }
    if (pattern) result.add(pattern);
    result.add("people");
  }
  const parts = reply(ctx.view, turnId);
  const part = parts[0];
  if (
    parts.length === 1 &&
    part.kind === "text" &&
    !part.interrupted &&
    typeof part.value === "string" &&
    part.value.length <= 4096 &&
    part.value.trim()
  ) {
    const text = part.value.trim();
    const direct = ctx.conversation?.space?.type === "direct";
    if (direct && (dmRedirect.test(text) || directOnlyRefusal.test(text)))
      result.add("redundant_dm_redirect");
    if (
      policy?.fileTool &&
      attachmentClaim.test(text) &&
      failedDelivery(ctx, turnId, policy.fileTool)
    )
      result.add("false_delivery");
    const signal = policy?.classify?.({ reply: text, direct });
    if (signal?.issue && issueCodes.includes(signal.issue)) result.add(signal.issue);
    if (signal?.pattern && patterns.includes(signal.pattern)) result.add(signal.pattern);
    result.add("people");
  }
  return [...result].filter((code) => buckets.includes(code));
}

export async function recordFriction(c: Config, ctx: HookContext, turnId: string, ended: number) {
  const week = monday(ended / 1000);
  if (week !== monday(Date.now() / 1000)) return;
  try {
    const caller = enrolled(c, ctx);
    if (!caller || !sameAuthor(ctx, turnId)) return;
    const labels = classify(c, ctx, turnId);
    if (!labels.length) return;
    await ensurePseudonymKey(c);
    const scope = namespace(c);
    const marks = labels.map((label) => {
      const id = pseudonym(
        c,
        JSON.stringify([
          "friction-v1",
          scope,
          week,
          label,
          caller.authenticator,
          caller.issuer,
          caller.principalId,
        ]),
      );
      return `${label}.${id}`;
    });
    marks.push(`day-${Math.floor((ended / 1000 - week) / DAY)}`);
    const written = await awaitChunkWithSignal(
      store(c).markFriction(week, marks),
      AbortSignal.timeout(5_000),
    );
    if (!written.aborted) return;
    throw new Error("Friction write timed out");
  } catch {
    try {
      await awaitChunkWithSignal(store(c).markFriction(week, ["gap"]), AbortSignal.timeout(2_000));
    } catch {
      console.warn("Self-improvement friction collection unavailable");
    }
  }
}

function summarize(window: Window, marks: string[]): FrictionReport {
  if (marks.length > LIMIT) return { window, status: "unavailable" };
  const counts = new Map<string, number>();
  const unique = new Set(marks);
  for (let day = 0; day < 7; day++) {
    if (!unique.delete(`day-${day}`)) return { window, status: "unavailable" };
  }
  for (const mark of unique) {
    const [name, id] = mark.split(".");
    if (!buckets.includes(name) || !/^[a-f0-9]{32}$/.test(id) || mark !== `${name}.${id}`)
      return { window, status: "unavailable" };
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const people = counts.get("people") ?? 0;
  if ([...counts.values()].some((n) => n > people)) return { window, status: "unavailable" };
  if (people < 20) return { window, status: "withheld" };
  function top<T extends FrictionIssue | FrictionPattern>(codes: T[], prefix = "") {
    return codes
      .map((code) => ({ code, people: counts.get(prefix + code) ?? 0 }))
      .filter((row) => row.people >= 5 && people - row.people >= 5)
      .sort((a, b) => b.people - a.people || a.code.localeCompare(b.code, "en"))
      .slice(0, 3);
  }
  const rank = (prefix: string) =>
    top(issueCodes, prefix).map(({ code, people: n }) => ({
      issue: code,
      label: issues[code],
      people: n,
      percent: Math.round((1000 * n) / people) / 10,
    }));
  return {
    window,
    status: "ready",
    people,
    top: rank(""),
    unlinked: rank("report-"),
    discovery: top(patterns).map(({ code, people }) => ({ pattern: code, people })),
  };
}

export async function weeklyFriction(c: Config, ctx: Context): Promise<FrictionReport> {
  const policy = c.telemetry.friction;
  const caller = privateCaller(ctx);
  let allowed = false;
  if (caller && policy) {
    try {
      allowed = (await policy.authorize(caller)) === true;
    } catch {
      throw new Error("Weekly friction authorization unavailable");
    }
  }
  if (!allowed)
    throw new Error("Weekly friction requires separate authorization in a private conversation");
  return readSnapshot(c);
}

async function readSnapshot(c: Config): Promise<FrictionReport> {
  const now = Date.now() / 1000;
  const to = monday(now);
  const window = { from: to - WEEK, to };
  if (now < to + 300) return { window, status: "unavailable" };
  try {
    const db = store(c);
    const sealed = await db.get<FrictionReport>(`friction:${window.from}`);
    if (sealed) return sealed;
    const marks = await db.frictionMarks(window.from, LIMIT + 1);
    if (monday(Date.now() / 1000) !== to) return { window, status: "unavailable" };
    const report = summarize(window, marks);
    if (report.status === "unavailable") return report;
    return await db.sealFriction(report);
  } catch {
    return { window, status: "unavailable" };
  }
}

export async function frictionFindings(c: Config): Promise<Finding[]> {
  const approved = c.telemetry.friction?.shareWithCycles;
  if (!approved?.length) return [];
  const report = await readSnapshot(c);
  if (report.status !== "ready") return [];
  const week = new Date(report.window.from * 1000).toISOString().slice(0, 10);
  return report.top
    .filter((row) => approved.includes(row.issue))
    .map(({ issue, people }) => ({
      id: digest(["friction", issue, week]).slice(0, 24),
      target: `friction:${issue}`,
      metric: "correction",
      count: people,
      samples: report.people,
      principals: people,
      summary: `Week starting ${week} UTC: ${issues[issue]} (${people}/${report.people} measured people, not executions). This is a signal, not a diagnosis. Reproduce with synthetic inputs before changing behavior.`,
    }));
}
