export interface LoopTimelineStep {
  readonly id: string;
  readonly shortLabel: string;
  readonly label: string;
  readonly detail: string;
  readonly kind: "model" | "tool" | "runtime" | "park" | "result";
  readonly passesSoFar: number;
  readonly contextDeltaKb?: number;
  readonly memoryNote?: string;
  readonly activeLines?: readonly number[];
}

export interface LoopScenario {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly summary: string;
  readonly deltaBadge: string;
  readonly codeLines: readonly string[];
  readonly standard: {
    readonly roundTrips: number;
    readonly upfrontSchemas: string;
    readonly contextPayloadKb: number;
    readonly approvalsOrWaits: string;
    readonly steps: readonly [LoopTimelineStep, ...LoopTimelineStep[]];
  };
  readonly codeMode: {
    readonly roundTrips: number;
    readonly upfrontSchemas: string;
    readonly contextPayloadKb: number;
    readonly approvalsOrWaits: string;
    readonly keptInMemoryKb: number;
    readonly steps: readonly [LoopTimelineStep, ...LoopTimelineStep[]];
  };
}

export const codeModeLoopScenarios: readonly [LoopScenario, ...LoopScenario[]] = [
  {
    id: "release-readiness",
    label: "Release readiness",
    prompt:
      "Check 12 production services, review any with error rate above 1%, and request deploy approval for the API.",
    summary:
      "Collapses 14 tool calls, in-memory filtering, a subagent review, and an approval gate into one program.",
    deltaBadge: "99% less context · 2.5× fewer model calls",
    codeLines: [
      "const services = await tools.ops__list_services({});",
      "const checks = await Promise.all(",
      "  services.map((s) => tools.ops__get_metrics({ id: s.id }))",
      ");",
      "const degraded = checks.filter((c) => c.errorRate > 0.01);",
      "const [review, deploy] = await Promise.all([",
      '  ctx.agent("release-reviewer", {',
      "    message: JSON.stringify(degraded),",
      '    outputSchema: { type: "object", properties: { safe: { type: "boolean" } } },',
      "  }),",
      '  tools.gated_deploy({ service: "api", degraded: degraded.length }),',
      "]);",
      "return { degraded: degraded.length, review, deploy };",
    ],
    standard: {
      roundTrips: 5,
      upfrontSchemas: "36 tools upfront",
      contextPayloadKb: 188,
      approvalsOrWaits: "Sequential waits across steps",
      steps: [
        {
          id: "std-1",
          shortLabel: "List services",
          label: "Model call 1 · Reads all tool schemas and calls ops__list_services",
          detail: "All 12 service records (48 KB raw JSON) enter model context.",
          kind: "model",
          passesSoFar: 1,
          contextDeltaKb: 48,
        },
        {
          id: "std-2",
          shortLabel: "12 metrics",
          label: "Model call 2 · Requests 12 ops__get_metrics calls",
          detail: "12 raw telemetry payloads (132 KB) stream back into model context.",
          kind: "tool",
          passesSoFar: 2,
          contextDeltaKb: 132,
        },
        {
          id: "std-3",
          shortLabel: "Filter & review",
          label: "Model call 3 · Filters in tokens and calls release-reviewer",
          detail: "Re-reads 180 KB of raw JSON to pick 3 services, then waits on the subagent.",
          kind: "model",
          passesSoFar: 3,
          contextDeltaKb: 6,
        },
        {
          id: "std-4",
          shortLabel: "Deploy gate",
          label: "Model call 4 · Calls gated_deploy and waits for approval",
          detail: "Approval waits behind the previous subagent step.",
          kind: "park",
          passesSoFar: 4,
          contextDeltaKb: 2,
        },
        {
          id: "std-5",
          shortLabel: "Final reply",
          label: "Model call 5 · Writes final response",
          detail: "5 model calls; 188 KB of intermediate payloads billed as input tokens.",
          kind: "result",
          passesSoFar: 5,
        },
      ],
    },
    codeMode: {
      roundTrips: 2,
      upfrontSchemas: "workflow + catalog search",
      contextPayloadKb: 1.4,
      approvalsOrWaits: "1 batched pause",
      keptInMemoryKb: 186.6,
      steps: [
        {
          id: "cm-1",
          shortLabel: "Write program",
          label: "Model call 1 · Writes one JavaScript program",
          detail: "Control flow, parallel calls, and filtering are expressed once in JavaScript.",
          kind: "model",
          passesSoFar: 1,
          activeLines: [1],
        },
        {
          id: "cm-2",
          shortLabel: "12× parallel",
          label: "QuickJS · Fetches 12 service metrics and filters in memory",
          detail: "Promise.all runs up to 32 inline calls concurrently inside one step.",
          kind: "runtime",
          passesSoFar: 1,
          memoryNote: "186.6 KB stays in QuickJS memory",
          activeLines: [2, 3, 4, 5],
        },
        {
          id: "cm-3",
          shortLabel: "Paused",
          label: "Paused · Subagent review finishes, then deploy approval opens",
          detail:
            "eve runs the un-gated subagent first, opens the approval prompt, and releases compute until resolved.",
          kind: "park",
          passesSoFar: 1,
          activeLines: [6, 7, 8, 9, 10, 11, 12],
        },
        {
          id: "cm-4",
          shortLabel: "Return & reply",
          label: "Model call 2 · Receives 1.4 KB JSON summary and answers",
          detail:
            "Only the 1.4 KB return value enters model context; raw metrics stay out of the prompt.",
          kind: "result",
          passesSoFar: 2,
          contextDeltaKb: 1.4,
          activeLines: [13],
        },
      ],
    },
  },
  {
    id: "mcp-catalog-audit",
    label: "Large MCP catalog",
    prompt:
      "Search connected Linear and Stripe MCP servers, join 50 open bugs with customer MRR, and return the top 5.",
    summary:
      "Finds only the needed tools from a 120-tool MCP catalog via search() and joins 50 records in memory.",
    deltaBadge: "99.6% less context · 2× fewer model calls",
    codeLines: [
      'const found = await search({ query: "linear__ issues" });',
      "const listIssues = found.results[0].tool;",
      'const issues = await tools[listIssues]({ label: "bug", limit: 50 });',
      "const enriched = await Promise.all(",
      "  issues.map(async (issue) => {",
      "    const acct = await tools.stripe__get_customer({ id: issue.customerId });",
      "    return { id: issue.id, title: issue.title, mrr: acct.mrr };",
      "  })",
      ");",
      "return enriched.sort((a, b) => b.mrr - a.mrr).slice(0, 5);",
    ],
    standard: {
      roundTrips: 4,
      upfrontSchemas: "120 MCP schemas upfront",
      contextPayloadKb: 232,
      approvalsOrWaits: "50 raw tool results in context",
      steps: [
        {
          id: "mcp-std-1",
          shortLabel: "Load schemas",
          label: "Model call 1 · Reads 120 MCP tool schemas and calls list_issues",
          detail: "50 full issue objects with descriptions and metadata (92 KB) enter context.",
          kind: "model",
          passesSoFar: 1,
          contextDeltaKb: 92,
        },
        {
          id: "mcp-std-2",
          shortLabel: "50 billing calls",
          label: "Model call 2 · Issues 50 stripe__get_customer calls",
          detail: "50 billing payloads (140 KB) enter context before any sorting happens.",
          kind: "tool",
          passesSoFar: 2,
          contextDeltaKb: 140,
        },
        {
          id: "mcp-std-3",
          shortLabel: "Sort in tokens",
          label: "Model call 3 · Sorts 50 customers in output tokens",
          detail: "Re-reads 232 KB of raw JSON to rank accounts instead of running Array.sort.",
          kind: "model",
          passesSoFar: 3,
        },
        {
          id: "mcp-std-4",
          shortLabel: "Final reply",
          label: "Model call 4 · Writes top 5 summary",
          detail: "4 model calls and 232 KB of raw JSON in context for a 5-row answer.",
          kind: "result",
          passesSoFar: 4,
        },
      ],
    },
    codeMode: {
      roundTrips: 2,
      upfrontSchemas: "0 MCP upfront · search()",
      contextPayloadKb: 0.9,
      approvalsOrWaits: "Mid-program OAuth sign-in if needed",
      keptInMemoryKb: 231.1,
      steps: [
        {
          id: "mcp-cm-1",
          shortLabel: "Discover in JS",
          label: "Model call 1 · Writes one search, join, and sort program",
          detail: "search() returns matching tool names and TypeScript signatures inside QuickJS.",
          kind: "model",
          passesSoFar: 1,
          activeLines: [1, 2],
        },
        {
          id: "mcp-cm-2",
          shortLabel: "Join 50 records",
          label: "QuickJS · Fetches 50 issues and joins with Stripe MRR",
          detail:
            "Raw JSON outputs bypass toModelOutput and validate against declared outputSchema.",
          kind: "runtime",
          passesSoFar: 1,
          memoryNote: "231.1 KB joined in QuickJS memory",
          activeLines: [3, 4, 5, 6, 7, 8, 9],
        },
        {
          id: "mcp-cm-3",
          shortLabel: "Sort top 5",
          label: "QuickJS · Sorts and returns top 5 slice",
          detail: "Exact numeric sorting runs in JavaScript rather than token prediction.",
          kind: "runtime",
          passesSoFar: 1,
          contextDeltaKb: 0.9,
          activeLines: [10],
        },
        {
          id: "mcp-cm-4",
          shortLabel: "Final reply",
          label: "Model call 2 · Presents the top 5 bugs",
          detail: "2 model calls total with deterministic numeric ranking.",
          kind: "result",
          passesSoFar: 2,
          activeLines: [10],
        },
      ],
    },
  },
  {
    id: "batch-triage",
    label: "Batch subagent fan-out",
    prompt:
      "Classify 18 open support tickets using a fast subagent model and summarize only P0 escalations.",
    summary:
      "Runs 18 structured subagent calls in Promise.all and returns only the escalated items.",
    deltaBadge: "99.5% less context · 2× fewer model calls",
    codeLines: [
      "const tickets = await tools.helpdesk__list_open({ limit: 18 });",
      "const classified = await Promise.all(",
      "  tickets.map((t) =>",
      '    ctx.agent("agent", {',
      '      model: "haiku",',
      "      message: `Classify ticket ${t.id}: ${t.subject}`,",
      '      outputSchema: { type: "object", properties: { id: { type: "string" }, severity: { type: "string" } } },',
      "    })",
      "  )",
      ");",
      'return classified.filter((item) => item.severity === "P0");',
    ],
    standard: {
      roundTrips: 4,
      upfrontSchemas: "Helpdesk + agent tools",
      contextPayloadKb: 112,
      approvalsOrWaits: "18 background task receipts",
      steps: [
        {
          id: "tri-std-1",
          shortLabel: "Fetch 18 tickets",
          label: "Model call 1 · Fetches 18 full ticket threads",
          detail: "All 18 ticket bodies (76 KB) enter the root conversation.",
          kind: "tool",
          passesSoFar: 1,
          contextDeltaKb: 76,
        },
        {
          id: "tri-std-2",
          shortLabel: "Start 18 tasks",
          label: "Model call 2 · Starts 18 subagent calls",
          detail: "Each call returns a background task receipt into the root context.",
          kind: "model",
          passesSoFar: 2,
          contextDeltaKb: 10,
        },
        {
          id: "tri-std-3",
          shortLabel: "18 replies",
          label: "Model call 3 · 18 subagent results return to the root model",
          detail: "Every subagent reply (including non-P0 tickets) enters the root context.",
          kind: "park",
          passesSoFar: 3,
          contextDeltaKb: 26,
        },
        {
          id: "tri-std-4",
          shortLabel: "Filter & reply",
          label: "Model call 4 · Root model filters and summarizes P0 tickets",
          detail: "112 KB passed through the root model for 2 escalations.",
          kind: "result",
          passesSoFar: 4,
        },
      ],
    },
    codeMode: {
      roundTrips: 2,
      upfrontSchemas: "workflow + agent({ models })",
      contextPayloadKb: 0.6,
      approvalsOrWaits: "1 wait for all 18 subagents",
      keptInMemoryKb: 111.4,
      steps: [
        {
          id: "tri-cm-1",
          shortLabel: "Write program",
          label: "Model call 1 · Writes one program to run subagents in parallel",
          detail: "Routes classification to a fast model key while keeping root context clean.",
          kind: "model",
          passesSoFar: 1,
          activeLines: [1],
        },
        {
          id: "tri-cm-2",
          shortLabel: "18× subagents",
          label: "Paused · 18 subagent sessions run in parallel",
          detail:
            "The program parks without holding compute until all 18 structured replies finish.",
          kind: "park",
          passesSoFar: 1,
          memoryNote: "111.4 KB kept out of root context",
          activeLines: [2, 3, 4, 5, 6, 7, 8, 9, 10],
        },
        {
          id: "tri-cm-3",
          shortLabel: "Filter P0s",
          label: "QuickJS · Filters to the 2 P0 escalations",
          detail:
            "Each subagent reply validates against outputSchema before filtering in JavaScript.",
          kind: "runtime",
          passesSoFar: 1,
          contextDeltaKb: 0.6,
          activeLines: [11],
        },
        {
          id: "tri-cm-4",
          shortLabel: "Final reply",
          label: "Model call 2 · Root model writes escalation brief",
          detail: "2 model calls total; no task receipt clutter in conversation history.",
          kind: "result",
          passesSoFar: 2,
          activeLines: [11],
        },
      ],
    },
  },
];

export type LineBadgeTone =
  | "completed"
  | "parked"
  | "replayed"
  | "abandoned"
  | "rejected"
  | "steered";

export interface LineBadge {
  readonly label: string;
  readonly tone: LineBadgeTone;
}

export type TraceSpanStatus =
  | "pending"
  | "running"
  | "parked"
  | "completed"
  | "replayed"
  | "abandoned"
  | "rejected"
  | "interrupted";

export interface LifecycleTraceSpan {
  readonly id: string;
  readonly label: string;
  readonly kind: "workflow" | "tool" | "connection" | "agent";
  readonly status: TraceSpanStatus;
  readonly note?: string;
  readonly line?: number;
}

export interface LifecycleStateNode<StateId extends string = string> {
  readonly id: StateId;
  readonly phaseTitle: string;
  readonly runtimeBadge: string;
  readonly runtimeTone: "neutral" | "parked" | "success" | "warning" | "error";
  readonly explanation: string;
  readonly activeLines: readonly number[];
  readonly lineBadges?: Readonly<Record<number, LineBadge>>;
  readonly continuationNote?: string;
  readonly traceSpans: readonly LifecycleTraceSpan[];
  readonly outputJson?: string;
  readonly actions?: readonly {
    readonly label: string;
    readonly nextStateId: StateId;
    readonly primary?: boolean;
  }[];
}

export interface LifecycleScenario<StateId extends string = string> {
  readonly id: string;
  readonly label: string;
  readonly shortGoal: string;
  readonly codeLines: readonly string[];
  readonly initialStateId: StateId;
  readonly states: Readonly<Record<StateId, LifecycleStateNode<StateId>>>;
}

function defineLifecycleScenario<StateId extends string>(
  scenario: LifecycleScenario<StateId>,
): LifecycleScenario {
  const states: Record<string, LifecycleStateNode> = {};
  for (const key of Object.keys(scenario.states) as StateId[]) {
    states[key] = scenario.states[key];
  }
  return {
    id: scenario.id,
    label: scenario.label,
    shortGoal: scenario.shortGoal,
    codeLines: scenario.codeLines,
    initialStateId: scenario.initialStateId,
    states,
  };
}

export const codeModeLifecycleScenarios: readonly [LifecycleScenario, ...LifecycleScenario[]] = [
  defineLifecycleScenario<"parked" | "approved-both" | "denied-one">({
    id: "batched-approval",
    label: "Batched Promise.all",
    shortGoal:
      "Two approval-gated tools and a subagent pause in one batch, release compute, and resume on the exact await line—even if one call is denied inside .catch().",
    codeLines: [
      'const items = await tools["public-catalog__list_items"]({});',
      "const [deploy, rotation, note] = await Promise.all([",
      '  tools.gated_deploy({ service: "api" })',
      "    .catch((err) => ({ skipped: true, reason: err.message })),",
      '  tools.rotate_webhook_secret({ env: "prod" }),',
      '  ctx.agent("release-note", { message: `Check ${items.length} items` }),',
      "]);",
      "return { count: items.length, deploy, rotation, note };",
    ],
    initialStateId: "parked",
    states: {
      parked: {
        id: "parked",
        phaseTitle: "Subagent finished; parked on batched approvals",
        runtimeBadge: "Parked · no compute held",
        runtimeTone: "parked",
        explanation:
          "Line 1 finished inline, and the un-gated release-note subagent ran first. Once it finished, eve opened both approval-gated tools in one batched prompt and saved the VM state.",
        activeLines: [2, 3, 5],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          3: { label: "awaiting approval", tone: "parked" },
          5: { label: "awaiting approval", tone: "parked" },
          6: { label: "completed", tone: "completed" },
        },
        continuationNote:
          "Saved VM state survives restarts and redeploys (up to 8 MiB and 365 days).",
        traceSpans: [
          {
            id: "call-1",
            label: "workflow",
            kind: "workflow",
            status: "parked",
            note: "checkpointed",
          },
          {
            id: "call-1/1",
            label: "public-catalog__list_items",
            kind: "connection",
            status: "completed",
            note: "inline",
            line: 1,
          },
          {
            id: "call-1/2",
            label: "gated_deploy",
            kind: "tool",
            status: "parked",
            note: "approval prompt",
            line: 3,
          },
          {
            id: "call-1/3",
            label: "rotate_webhook_secret",
            kind: "tool",
            status: "parked",
            note: "approval prompt",
            line: 5,
          },
          {
            id: "call-1/4",
            label: "release-note",
            kind: "agent",
            status: "completed",
            note: "ran before prompt",
            line: 6,
          },
        ],
        actions: [
          { label: "Approve both", nextStateId: "approved-both", primary: true },
          { label: "Deny gated_deploy", nextStateId: "denied-one" },
        ],
      },
      "approved-both": {
        id: "approved-both",
        phaseTitle: "Resumed from saved state and completed",
        runtimeBadge: "Completed",
        runtimeTone: "success",
        explanation:
          "Both approved tools finished. eve restored the VM at line 7 with all three values—neither line 1 nor the subagent re-ran—and returned one JSON payload to the model.",
        activeLines: [8],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          3: { label: "approved", tone: "completed" },
          5: { label: "approved", tone: "completed" },
          6: { label: "completed", tone: "completed" },
          8: { label: "returned", tone: "completed" },
        },
        traceSpans: [
          {
            id: "call-1",
            label: "workflow",
            kind: "workflow",
            status: "completed",
            note: "4 calls",
          },
          {
            id: "call-1/1",
            label: "public-catalog__list_items",
            kind: "connection",
            status: "completed",
            line: 1,
          },
          { id: "call-1/2", label: "gated_deploy", kind: "tool", status: "completed", line: 3 },
          {
            id: "call-1/3",
            label: "rotate_webhook_secret",
            kind: "tool",
            status: "completed",
            line: 5,
          },
          { id: "call-1/4", label: "release-note", kind: "agent", status: "completed", line: 6 },
        ],
        outputJson: `{
  "result": {
    "count": 14,
    "deploy": { "deployed": "api" },
    "rotation": { "rotated": true },
    "note": "14 catalog items verified."
  },
  "calls": { "completed": 4 }
}`,
      },
      "denied-one": {
        id: "denied-one",
        phaseTitle: "Denial caught in JavaScript; program still finishes",
        runtimeBadge: "Completed · 1 rejected",
        runtimeTone: "warning",
        explanation:
          "Denying gated_deploy rejected its promise with a catchable ToolError. The script handled it in .catch(), kept the approved key rotation and subagent note, and recorded the rejection in calls and notCompleted.",
        activeLines: [4, 8],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          3: { label: "denied -> caught", tone: "rejected" },
          5: { label: "approved", tone: "completed" },
          6: { label: "completed", tone: "completed" },
          8: { label: "returned", tone: "completed" },
        },
        traceSpans: [
          {
            id: "call-1",
            label: "workflow",
            kind: "workflow",
            status: "completed",
            note: "3 ok, 1 rejected",
          },
          {
            id: "call-1/1",
            label: "public-catalog__list_items",
            kind: "connection",
            status: "completed",
            line: 1,
          },
          {
            id: "call-1/2",
            label: "gated_deploy",
            kind: "tool",
            status: "rejected",
            note: "caught in JS",
            line: 3,
          },
          {
            id: "call-1/3",
            label: "rotate_webhook_secret",
            kind: "tool",
            status: "completed",
            line: 5,
          },
          { id: "call-1/4", label: "release-note", kind: "agent", status: "completed", line: 6 },
        ],
        outputJson: `{
  "result": {
    "count": 14,
    "deploy": { "skipped": true, "reason": "The person asked to approve this call declined it, so it did not run." },
    "rotation": { "rotated": true },
    "note": "14 catalog items verified."
  },
  "calls": { "completed": 3, "rejected": 1 },
  "notCompleted": [
    { "tool": "gated_deploy", "outcome": "rejected", "input": "{\\"service\\":\\"api\\"}" }
  ]
}`,
        actions: [{ label: "Try approving both", nextStateId: "approved-both", primary: true }],
      },
    },
  }),
  defineLifecycleScenario<"signin-parked" | "signin-resumed">({
    id: "oauth-signin",
    label: "Mid-program OAuth",
    shortGoal:
      "When a connected MCP or OpenAPI tool requires user sign-in midway through a script, eve pauses the VM for OAuth and resumes without losing prior variables.",
    codeLines: [
      'const repo = await tools.get_repo_config({ name: "storefront" });',
      "const issues = await tools.linear__list_issues({ team: repo.team });",
      "const urgent = issues.filter((i) => i.priority === 1);",
      "return { team: repo.team, urgent: urgent.map((i) => i.title) };",
    ],
    initialStateId: "signin-parked",
    states: {
      "signin-parked": {
        id: "signin-parked",
        phaseTitle: "Paused for Linear OAuth sign-in",
        runtimeBadge: "Parked · sign-in required",
        runtimeTone: "parked",
        explanation:
          "Line 1 finished locally. On line 2, the Linear connection requested authorization. eve saved repo with the VM state and prompted the user to sign in.",
        activeLines: [2],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          2: { label: "awaiting OAuth", tone: "parked" },
        },
        continuationNote:
          "Credentials stay in the app runtime—the JavaScript program never sees OAuth tokens.",
        traceSpans: [
          {
            id: "call-1",
            label: "workflow",
            kind: "workflow",
            status: "parked",
            note: "sign-in pause",
          },
          { id: "call-1/1", label: "get_repo_config", kind: "tool", status: "completed", line: 1 },
          {
            id: "call-1/2",
            label: "linear__list_issues",
            kind: "connection",
            status: "parked",
            note: "OAuth needed",
            line: 2,
          },
        ],
        actions: [
          { label: "Complete Linear sign-in", nextStateId: "signin-resumed", primary: true },
        ],
      },
      "signin-resumed": {
        id: "signin-resumed",
        phaseTitle: "Signed in, resumed at line 2, and returned",
        runtimeBadge: "Completed · 2 calls",
        runtimeTone: "success",
        explanation:
          "After OAuth finished, eve ran linear__list_issues with the new token, restored the VM at line 3, filtered issues in JavaScript, and returned only the urgent titles.",
        activeLines: [3, 4],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          2: { label: "completed", tone: "completed" },
          4: { label: "returned", tone: "completed" },
        },
        traceSpans: [
          { id: "call-1", label: "workflow", kind: "workflow", status: "completed" },
          { id: "call-1/1", label: "get_repo_config", kind: "tool", status: "completed", line: 1 },
          {
            id: "call-1/2",
            label: "linear__list_issues",
            kind: "connection",
            status: "completed",
            note: "authenticated",
            line: 2,
          },
        ],
        outputJson: `{
  "result": {
    "team": "ENG",
    "urgent": ["Checkout timeout on Safari", "Webhook retry storm"]
  },
  "calls": { "completed": 2 }
}`,
      },
    },
  }),
  defineLifecycleScenario<"running-before-crash" | "crashed" | "replayed">({
    id: "crash-replay",
    label: "Crash & replay",
    shortGoal:
      "If the worker crashes mid-program, eve replays completed calls from recorded output, rejects in-flight calls so side effects aren't duplicated, and finishes without calling the model again.",
    codeLines: [
      'const invoice = await tools.billing__get_invoice({ id: "inv_94" });',
      "let receipt;",
      "try {",
      "  receipt = await tools.billing__send_reminder({ id: invoice.id });",
      "} catch (err) {",
      '  receipt = { status: "needs_check", error: err.message };',
      "}",
      "const log = await tools.audit__record({ invoiceId: invoice.id, receipt });",
      "return { invoiceId: invoice.id, receipt, auditId: log.id };",
    ],
    initialStateId: "running-before-crash",
    states: {
      "running-before-crash": {
        id: "running-before-crash",
        phaseTitle: "Running step · call-1/1 finished, call-1/2 in flight",
        runtimeBadge: "Running in QuickJS",
        runtimeTone: "neutral",
        explanation:
          "Line 1 (call-1/1) already recorded its output. Line 4 (call-1/2) has started sending a reminder email when the worker process crashes.",
        activeLines: [4],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          4: { label: "in flight", tone: "parked" },
        },
        traceSpans: [
          { id: "call-1", label: "workflow", kind: "workflow", status: "running" },
          {
            id: "call-1/1",
            label: "billing__get_invoice",
            kind: "connection",
            status: "completed",
            note: "recorded",
            line: 1,
          },
          {
            id: "call-1/2",
            label: "billing__send_reminder",
            kind: "connection",
            status: "running",
            note: "in flight",
            line: 4,
          },
          { id: "call-1/3", label: "audit__record", kind: "tool", status: "pending", line: 8 },
        ],
        actions: [{ label: "Simulate process crash", nextStateId: "crashed", primary: true }],
      },
      crashed: {
        id: "crashed",
        phaseTitle: "Process crashed before checkpoint",
        runtimeBadge: "Interrupted · recovering",
        runtimeTone: "error",
        explanation:
          "The model step already saved the program source before execution started, so recovery does not re-run the model. eve reads the recorded call events from the interrupted attempt.",
        activeLines: [4],
        lineBadges: {
          1: { label: "recorded output", tone: "replayed" },
          4: { label: "started, unfinished", tone: "abandoned" },
        },
        continuationNote:
          "Deterministic call IDs (call-1/1, call-1/2, call-1/3) distinguish completed, started, and unstarted calls.",
        traceSpans: [
          {
            id: "call-1",
            label: "workflow",
            kind: "workflow",
            status: "interrupted",
            note: "retry queued",
          },
          {
            id: "call-1/1",
            label: "billing__get_invoice",
            kind: "connection",
            status: "replayed",
            note: "saved output",
            line: 1,
          },
          {
            id: "call-1/2",
            label: "billing__send_reminder",
            kind: "connection",
            status: "abandoned",
            note: "unknown effect",
            line: 4,
          },
          {
            id: "call-1/3",
            label: "audit__record",
            kind: "tool",
            status: "pending",
            note: "never started",
            line: 8,
          },
        ],
        actions: [{ label: "Recover & replay step", nextStateId: "replayed", primary: true }],
      },
      replayed: {
        id: "replayed",
        phaseTitle: "Recovered without duplicating side effects",
        runtimeBadge: "Completed · replayed",
        runtimeTone: "success",
        explanation:
          "On retry, call-1/1 replayed its recorded invoice without calling Billing again. call-1/2 threw a ToolError because its outcome was unknown; catch recorded it, and unstarted call-1/3 ran once.",
        activeLines: [6, 8, 9],
        lineBadges: {
          1: { label: "replayed", tone: "replayed" },
          4: { label: "abandoned -> caught", tone: "abandoned" },
          8: { label: "completed", tone: "completed" },
          9: { label: "returned", tone: "completed" },
        },
        traceSpans: [
          {
            id: "call-1",
            label: "workflow",
            kind: "workflow",
            status: "completed",
            note: "0 extra model calls",
          },
          {
            id: "call-1/1",
            label: "billing__get_invoice",
            kind: "connection",
            status: "replayed",
            note: "not re-run",
            line: 1,
          },
          {
            id: "call-1/2",
            label: "billing__send_reminder",
            kind: "connection",
            status: "abandoned",
            note: "caught in JS",
            line: 4,
          },
          {
            id: "call-1/3",
            label: "audit__record",
            kind: "tool",
            status: "completed",
            note: "ran once",
            line: 8,
          },
        ],
        outputJson: `{
  "result": {
    "invoiceId": "inv_94",
    "receipt": {
      "status": "needs_check",
      "error": "The step running this call was interrupted. The call may or may not have taken effect."
    },
    "auditId": "aud_51"
  },
  "calls": { "completed": 2, "abandoned": 1 },
  "notCompleted": [
    { "tool": "billing__send_reminder", "outcome": "abandoned", "input": "{\\"id\\":\\"inv_94\\"}" }
  ]
}`,
      },
    },
  }),
  defineLifecycleScenario<"waiting-approval" | "steered">({
    id: "steering",
    label: "User steering",
    shortGoal:
      "When a user sends a new message while a program is running or parked on approval, eve withdraws the wait, stops the program cleanly, and hands control back to the model.",
    codeLines: [
      'const diff = await tools.get_release_diff({ service: "api" });',
      "const deploy = await tools.gated_deploy({",
      '  service: "api",',
      "  commits: diff.commits.length,",
      "});",
      "return { deploy };",
    ],
    initialStateId: "waiting-approval",
    states: {
      "waiting-approval": {
        id: "waiting-approval",
        phaseTitle: "Parked waiting for deploy approval",
        runtimeBadge: "Parked · awaiting approval",
        runtimeTone: "parked",
        explanation:
          "Line 1 already fetched the release diff. Line 2 is parked waiting for approval on gated_deploy when the user decides to hold the release instead.",
        activeLines: [2, 3, 4, 5],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          2: { label: "awaiting approval", tone: "parked" },
        },
        traceSpans: [
          { id: "call-1", label: "workflow", kind: "workflow", status: "parked" },
          { id: "call-1/1", label: "get_release_diff", kind: "tool", status: "completed", line: 1 },
          {
            id: "call-1/2",
            label: "gated_deploy",
            kind: "tool",
            status: "parked",
            note: "approval prompt",
            line: 2,
          },
        ],
        actions: [
          {
            label: 'Send message: "Hold off until tomorrow"',
            nextStateId: "steered",
            primary: true,
          },
        ],
      },
      steered: {
        id: "steered",
        phaseTitle: "Stopped early for new user message",
        runtimeBadge: "Steered · handed to model",
        runtimeTone: "warning",
        explanation:
          "eve withdraws the pending approval, ends the program with completed and rejected counts, and delivers the new message directly to the model.",
        activeLines: [2],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          2: { label: "steered", tone: "steered" },
        },
        traceSpans: [
          {
            id: "call-1",
            label: "workflow",
            kind: "workflow",
            status: "interrupted",
            note: "stopped early",
          },
          { id: "call-1/1", label: "get_release_diff", kind: "tool", status: "completed", line: 1 },
          {
            id: "call-1/2",
            label: "gated_deploy",
            kind: "tool",
            status: "rejected",
            note: "withdrawn",
            line: 2,
          },
        ],
        outputJson: `{
  "error": "Stopped early because a new message arrived. Calls that completed before this are not undone.",
  "calls": { "completed": 1, "rejected": 1 },
  "notCompleted": [
    { "tool": "gated_deploy", "outcome": "rejected", "input": "{\\"service\\":\\"api\\",\\"commits\\":6}" }
  ]
}`,
      },
    },
  }),
];

export type MatrixCategory = "all" | "pauses" | "composition" | "safety";

export interface HarnessComparisonRow {
  readonly id: string;
  readonly category: Exclude<MatrixCategory, "all">;
  readonly feature: string;
  readonly standardLoop: string;
  readonly statelessRunner: string;
  readonly eveCodeMode: string;
  readonly eveDetail: string;
}

export const codeModeHarnessComparison: readonly HarnessComparisonRow[] = [
  {
    id: "round-trips",
    category: "composition",
    feature: "Multi-step loops & filtering",
    standardLoop: "1 model call per step; raw payloads enter context",
    statelessRunner: "1 program; intermediate data stays in VM",
    eveCodeMode: "1 program; up to 1,024 calls",
    eveDetail:
      "Inside the isolated JavaScript runtime, programs loop, map, filter, and join raw JSON payloads up to 4 MiB per call while returning only a compact summary (truncated over 10,000 estimated tokens).",
  },
  {
    id: "discovery",
    category: "composition",
    feature: "Large MCP & OpenAPI catalogs",
    standardLoop: "Upfront schemas or extra search steps",
    statelessRunner: "Progressive search inside program",
    eveCodeMode: "On-demand search() with TS signatures",
    eveDetail:
      "Deferred tools, MCP servers, and OpenAPI connections stay out of the prompt until search({ query }) returns matching flat catalog names and TypeScript input/output signatures.",
  },
  {
    id: "zero-compute-pauses",
    category: "pauses",
    feature: "Durable pauses",
    standardLoop: "Often holds open requests or workers",
    statelessRunner: "Stateless isolates time out across waits",
    eveCodeMode: "Saved VM state parks up to 365 days",
    eveDetail:
      "When a program awaits an approval, OAuth sign-in, workflow tool, or subagent, eve saves VM state (up to 8 MiB) in the session workflow and releases compute until the wait finishes.",
  },
  {
    id: "parallel-approvals",
    category: "pauses",
    feature: "Parallel Promise.all approvals",
    standardLoop: "Separate steps for tools, waits, and subagents",
    statelessRunner: "Often limited to sequential calls on pause",
    eveCodeMode: "Batched approvals & sign-ins in Promise.all",
    eveDetail:
      "Concurrent gated calls inside Promise.all surface as one batched approval prompt. Approved calls run and denied calls reject with a catchable ToolError inside JavaScript.",
  },
  {
    id: "crash-recovery",
    category: "pauses",
    feature: "Mid-program crash recovery",
    standardLoop: "Re-runs the model or loses loop progress",
    statelessRunner: "Whole script fails; risks duplicate writes",
    eveCodeMode: "Replays completed calls; rejects in-flight calls",
    eveDetail:
      "Every nested call gets a deterministic ID (<callId>/<index>). After a crash, completed calls return recorded outputs without running again, and calls that started without finishing throw a catchable ToolError counted as abandoned.",
  },
  {
    id: "subagents",
    category: "composition",
    feature: "Subagent fan-out",
    standardLoop: "Each child emits a receipt and wakes root",
    statelessRunner: "Tools and HTTP connectors only",
    eveCodeMode: "ctx.agent() fan-out with outputSchema",
    eveDetail:
      "Call up to maxSubagents (default 100, cap 128) child agents via ctx.agent(name, { message, outputSchema?, model? }) inside Promise.all alongside ordinary and MCP tools.",
  },
  {
    id: "schemas",
    category: "safety",
    feature: "Raw JSON & outputSchema",
    standardLoop: "Model reads formatted toModelOutput output",
    statelessRunner: "Untyped stdout or manual checks",
    eveCodeMode: "Raw JSON validated against outputSchema",
    eveDetail:
      "Code mode bypasses toModelOutput so JavaScript reads structured JSON directly. Declared outputSchema definitions on direct, MCP (structured JSON), and non-empty 2xx OpenAPI tools are enforced at runtime, throwing InvalidToolOutput on mismatch.",
  },
  {
    id: "isolation-portability",
    category: "safety",
    feature: "Isolation & portability",
    standardLoop: "Runs tools directly in app runtime",
    statelessRunner: "Often tied to one cloud isolate or local CLI",
    eveCodeMode: "Bundled QuickJS-WASM; Vercel or Postgres",
    eveDetail:
      "Programs run in a bundled QuickJS-WASM engine with no fetch, filesystem, timers, imports, or secret access—nothing extra to provision, and identical behavior on Vercel and self-hosted deployments.",
  },
  {
    id: "observability",
    category: "safety",
    feature: "Nested traces & steering",
    standardLoop: "Flat tool spans per step",
    statelessRunner: "Opaque script blob; hard to interrupt",
    eveCodeMode: "Nested Agent Runs / eve traces + steering",
    eveDetail:
      "Nested calls emit standard call.requested and call.settled events parented to the outer workflow call, nesting in Agent Runs and eve traces while keeping channel typing indicators quiet.",
  },
];

export function renderCodeModeLoopCompareMarkdown(): string {
  return codeModeLoopScenarios
    .map((scenario) =>
      [
        `**${scenario.label}** (${scenario.deltaBadge})`,
        "",
        `Prompt: "${scenario.prompt}"`,
        "",
        `- **Standard tool loop**: ${scenario.standard.roundTrips} model calls, ~${scenario.standard.contextPayloadKb} KB entering model context (${scenario.standard.upfrontSchemas}; ${scenario.standard.approvalsOrWaits}).`,
        `- **eve code mode**: ${scenario.codeMode.roundTrips} model calls, ~${scenario.codeMode.contextPayloadKb} KB entering model context (${scenario.codeMode.keptInMemoryKb} KB kept in VM memory; ${scenario.codeMode.upfrontSchemas}; ${scenario.codeMode.approvalsOrWaits}).`,
        "",
        "```js",
        ...scenario.codeLines,
        "```",
      ].join("\n"),
    )
    .join("\n\n");
}

export function renderCodeModeLifecycleExplorerMarkdown(): string {
  return codeModeLifecycleScenarios
    .map((scenario) => {
      const states = Object.values(scenario.states).map(
        (state) => `- **${state.phaseTitle}** (${state.runtimeBadge}): ${state.explanation}`,
      );
      return [
        `**${scenario.label}**`,
        "",
        scenario.shortGoal,
        "",
        "```js",
        ...scenario.codeLines,
        "```",
        "",
        ...states,
      ].join("\n");
    })
    .join("\n\n");
}

export function renderCodeModeHarnessMatrixMarkdown(): string {
  const header =
    "| Feature | Standard loop | Stateless runner | eve code mode |\n| --- | --- | --- | --- |";
  const rows = codeModeHarnessComparison.map(
    (row) =>
      `| ${row.feature} | ${row.standardLoop} | ${row.statelessRunner} | ${row.eveCodeMode} |`,
  );
  return [header, ...rows].join("\n");
}
