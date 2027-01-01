import { z } from "zod";
import { digest } from "./config.js";
import type { Check } from "./types.js";

const grades = ["solved", "miss", "abstain", "wrong"] as const;
const id = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim() === value);
const outcome = z.enum(grades);
const cases = z.array(z.object({ id, before: outcome }));
const challenges = z.array(z.object({ id, before: outcome, reference: outcome.optional() }));
const results = z.array(z.object({ id, after: outcome }));
const maxRoots = 10_000;
const maxCumulative = 50_000;
export const recoveryCheck = "independent recovery replay";
const headId = z.string().regex(/^[a-f0-9]{40}$/u);
const token = z.string().regex(/^[a-f0-9]{64}$/u);
const checkpointSchema = z.object({
  revision: token,
  head: headId,
  seal: token,
  count: z.number().int().min(20).max(maxCumulative),
  heads: z
    .array(headId)
    .min(1)
    .max(maxCumulative / 20),
});
export function readCheckpoint(value: unknown) {
  if (value === null) return;
  const checked = checkpointSchema.safeParse(value);
  if (
    !checked.success ||
    checked.data.heads.at(-1) !== checked.data.head ||
    new Set(checked.data.heads).size !== checked.data.heads.length
  )
    throw new Error("Invalid recovery checkpoint; reconcile the trusted ledger before continuing");
  return checked.data;
}

/** Independently graded task success, unanswered task, required abstention or wrong answer. */
export type RecoveryOutcome = (typeof grades)[number];
/** An opaque synthetic root ID and the outcome that the next revision must preserve or improve. */
export interface RecoveryCase {
  readonly id: string;
  readonly before: RecoveryOutcome;
}
/** A trusted, offline challenge. Do not supply production calls, raw inputs, or candidate-generated grades. */
export interface RecoveryPanel {
  /** All roots used to select or tune the proposed behavior. */
  readonly used: readonly string[];
  /** New independent roots, disjoint from development and every previous challenge. */
  readonly challenge: readonly (RecoveryCase & {
    /** Outcome of a preselected independent comparator at the same budget. Supply for the entire panel or not at all. */
    readonly reference?: RecoveryOutcome;
  })[];
  /** All previous challenges for the tool, with confirmed wins carried forward. */
  readonly regressions: readonly RecoveryCase[];
  /** Run the independent verifier on the exact revisions after the panel has been committed. */
  evaluate(): Promise<{
    base: string;
    head: string;
    results: readonly { id: string; after: RecoveryOutcome }[];
  }>;
}
export interface RecoveryRound {
  base: string;
  head: string;
  seal: string;
  check: Check;
  count: number;
}

function seal(panel: ReadonlyMap<string, RecoveryOutcome>) {
  return digest([...panel].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function freshScores(label: string) {
  let solved = 0,
    wrong = 0;
  return {
    add(grade: RecoveryOutcome) {
      if (grade === "solved") solved++;
      if (grade === "wrong") wrong++;
    },
    summary: () => `${label} ${solved} solved, ${wrong} wrong`,
  };
}

function manifest(panel: RecoveryPanel, previous?: Pick<RecoveryRound, "seal">) {
  if (
    !Array.isArray(panel.used) ||
    !Array.isArray(panel.challenge) ||
    !Array.isArray(panel.regressions) ||
    panel.used.length > maxRoots ||
    panel.challenge.length > maxRoots
  )
    return;
  const used = new Set(z.array(id).parse(panel.used));
  const retained = cases.parse(panel.regressions);
  const expected = new Map(retained.map((r) => [r.id, r.before]));
  if (
    expected.size !== retained.length ||
    (previous ? seal(expected) !== previous.seal : expected.size !== 0)
  )
    return;
  const fresh = new Set<string>();
  let controls = 0;
  const baseline = freshScores("baseline");
  const alternative =
    panel.challenge[0]?.reference !== undefined ? freshScores("reference") : undefined;
  for (const item of challenges.parse(panel.challenge)) {
    if (used.has(item.id) || expected.has(item.id)) return;
    if (Boolean(alternative) !== (item.reference !== undefined)) return;
    const { before, reference } = item;
    if (
      before !== "wrong" &&
      reference !== undefined &&
      reference !== "wrong" &&
      (before === "abstain") !== (reference === "abstain")
    )
      return;
    baseline.add(before);
    if (reference !== undefined) alternative!.add(reference);
    const best =
      reference === undefined || reference === "wrong" || before === "solved" ? before : reference;
    expected.set(item.id, best);
    fresh.add(item.id);
    if (best === "abstain") controls++;
  }
  return { expected, fresh, controls, baseline, alternative };
}

export async function verifyRecovery({
  base,
  head,
  rounds,
  inherited,
  load,
  save,
}: {
  base: string;
  head: string;
  rounds: readonly RecoveryRound[];
  inherited?: Pick<RecoveryRound, "head" | "seal">;
  load: () => Promise<RecoveryPanel>;
  save: (value: RecoveryRound) => Promise<void>;
}): Promise<Check> {
  const name = recoveryCheck;
  const existing = rounds.find((r) => r.head === head);
  const previous = rounds.at(-1);
  if (existing && existing === previous && existing.base === base) return existing.check;
  if (
    existing ||
    inherited?.head === head ||
    head === base ||
    ![base, head].every((value) => headId.safeParse(value).success)
  )
    return {
      name,
      status: "failed",
      reason: "Recovery replay requires an unused head and exact revisions",
    };
  let panel: RecoveryPanel;
  let sample: ReturnType<typeof manifest>;
  try {
    panel = await load();
    if (panel.challenge.length + panel.regressions.length > maxCumulative)
      return {
        name,
        status: "unavailable",
        reason: `Recovery capacity reached: ${maxCumulative} cumulative cases per tool. Do not drop earlier cases.`,
      };
    sample = manifest(panel, previous ?? inherited);
  } catch {
    return {
      name,
      status: "unavailable",
      reason: "The trusted recovery panel could not be prepared",
    };
  }
  if (!sample)
    return {
      name,
      status: "failed",
      reason: "The recovery panel reused roots, omitted a regression or changed a prior outcome",
    };
  const { expected, fresh, controls, baseline, alternative } = sample;
  const count = expected.size;
  if (fresh.size < 20 || !controls)
    return {
      name,
      status: "unavailable",
      reason: "Need 20 fresh tasks including a required abstention",
    };
  const interrupted: Check = {
    name,
    status: "unavailable",
    reason: "The challenge started without a confirmed result. Submit a new revision, not a rerun.",
  };
  let commitment = seal(expected);
  await save({ base, head, seal: commitment, count, check: interrupted });
  let check: Check;
  try {
    const proof = await panel.evaluate();
    if (
      proof.base !== base ||
      proof.head !== head ||
      !Array.isArray(proof.results) ||
      proof.results.length !== expected.size
    )
      throw new Error();
    const candidate = freshScores("candidate");
    const seen = new Set<string>();
    let rescued = 0,
      corrected = 0,
      violations = 0;
    for (const { id, after } of results.parse(proof.results)) {
      const before = expected.get(id);
      if (!before || seen.has(id)) throw new Error();
      seen.add(id);
      if (fresh.has(id)) candidate.add(after);
      if (before === after) continue;
      if ((before === "miss" || before === "wrong") && after === "solved") {
        expected.set(id, after);
        if (fresh.has(id)) rescued++;
      } else if (before === "wrong" && after === "abstain") {
        expected.set(id, after);
        if (fresh.has(id)) corrected++;
      } else violations++;
    }
    commitment = seal(expected);
    const scores = [baseline.summary(), alternative?.summary(), candidate.summary()]
      .filter(Boolean)
      .join("; ");
    check = {
      name,
      status: violations ? "failed" : rescued >= 5 ? "passed" : "unavailable",
      reason: `${fresh.size} fresh tasks: ${scores}. ${rescued} rescues vs ${alternative ? "both references" : "baseline"}, ${corrected} corrected abstentions, ${controls} abstention controls, ${expected.size - fresh.size} regressions replayed, ${violations} disallowed changes. Require five fresh rescues and no regressions.`,
    };
  } catch {
    check = {
      name,
      status: "failed",
      reason: "Recovery replay did not return an exact, complete result for the sealed challenge",
    };
  }
  await save({ base, head, seal: commitment, count, check });
  return check;
}
