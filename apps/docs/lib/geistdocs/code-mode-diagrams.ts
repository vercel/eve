export interface LoopTimelineStep {
  readonly id: string;
  readonly shortLabel: string;
  readonly label: string;
  readonly detail: string;
  readonly kind: "model" | "tool" | "runtime" | "park" | "result";
  readonly contextDeltaKb?: number;
  readonly memoryNote?: string;
  readonly activeLines?: readonly number[];
}

export interface LoopScenario {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly summary: string;
  readonly codeLines: readonly string[];
  readonly standard: {
    readonly roundTrips: number;
    readonly upfrontSchemas: string;
    readonly contextPayloadKb: number;
    readonly approvalsOrWaits: string;
    readonly steps: readonly LoopTimelineStep[];
  };
  readonly codeMode: {
    readonly roundTrips: number;
    readonly upfrontSchemas: string;
    readonly contextPayloadKb: number;
    readonly approvalsOrWaits: string;
    readonly keptInMemoryKb: number;
    readonly steps: readonly LoopTimelineStep[];
  };
}

export const codeModeLoopScenarios: readonly LoopScenario[] = [
  {
    id: "release-readiness",
    label: "Release readiness",
    prompt:
      "Check 12 production services, review any with error rate above 1%, and request deploy approval for the API.",
    summary:
      "Collapses 14 tool calls, filtering, a subagent review, and an approval gate into one durable program.",
    codeLines: [
      'await search({ query: "service metrics" });',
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
      approvalsOrWaits: "Sequential waits across turns",
      steps: [
        {
          id: "std-1",
          shortLabel: "List services",
          label: "Round 1 · Model reads all schemas and calls ops__list_services",
          detail: "All 12 service records (48 KB raw JSON) enter model context.",
          kind: "model",
          contextDeltaKb: 48,
        },
        {
          id: "std-2",
          shortLabel: "12 metrics calls",
          label: "Round 2 · Model requests 12 ops__get_metrics calls",
          detail: "12 raw telemetry payloads (132 KB) stream back into model context.",
          kind: "tool",
          contextDeltaKb: 132,
        },
        {
          id: "std-3",
          shortLabel: "Filter & review",
          label: "Round 3 · Model filters in tokens and invokes release-reviewer",
          detail: "Model re-reads 180 KB of raw JSON to pick 3 services, then waits on subagent.",
          kind: "model",
          contextDeltaKb: 6,
        },
        {
          id: "std-4",
          shortLabel: "Deploy gate",
          label: "Round 4 · Model calls gated_deploy and pauses for approval",
          detail: "Approval waits until the subagent step already forced another model round-trip.",
          kind: "park",
          contextDeltaKb: 2,
        },
        {
          id: "std-5",
          shortLabel: "Final reply",
          label: "Round 5 · Model writes final response",
          detail: "5 inference passes; 188 KB of intermediate payloads billed as input tokens.",
          kind: "result",
        },
      ],
    },
    codeMode: {
      roundTrips: 2,
      upfrontSchemas: "1 tool + search()",
      contextPayloadKb: 1.4,
      approvalsOrWaits: "1 batched zero-compute pause",
      keptInMemoryKb: 186.6,
      steps: [
        {
          id: "cm-1",
          shortLabel: "Emit JS",
          label: "Round 1 · Model emits one JavaScript program",
          detail: "The model writes control flow, parallel fan-out, and filtering once.",
          kind: "model",
          activeLines: [1, 2],
        },
        {
          id: "cm-2",
          shortLabel: "12x parallel",
          label: "QuickJS · Discover tool and fetch 12 metrics in parallel",
          detail: "Promise.all runs up to 32 inline calls concurrently inside the program step.",
          kind: "runtime",
          memoryNote: "186.6 KB stays in QuickJS memory",
          activeLines: [3, 4, 5, 6],
        },
        {
          id: "cm-3",
          shortLabel: "Durable park",
          label: "Durable park · Subagent review + deploy approval in one batch",
          detail:
            "Signed continuation checkpoints the VM with zero compute held until both finish.",
          kind: "park",
          activeLines: [7, 8, 9, 10, 11, 12, 13],
        },
        {
          id: "cm-4",
          shortLabel: "Return & reply",
          label: "Round 2 · Return 1.4 KB summary and answer",
          detail:
            "Only the 1.4 KB return object enters model context; 186.6 KB of raw metrics never touch the prompt.",
          kind: "result",
          contextDeltaKb: 1.4,
          activeLines: [14],
        },
      ],
    },
  },
  {
    id: "mcp-catalog-audit",
    label: "Large MCP catalog",
    prompt:
      "Search connected Linear and Stripe MCP servers, join 50 open bug issues with customer MRR, and return the top 5.",
    summary:
      "Discovers only the two needed tools from a 120-tool MCP catalog and joins 50 records in JavaScript memory.",
    codeLines: [
      'await search({ query: "linear issues stripe customer mrr" });',
      'const issues = await tools.linear__list_issues({ label: "bug", limit: 50 });',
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
      upfrontSchemas: "120 MCP schemas",
      contextPayloadKb: 240,
      approvalsOrWaits: "50 individual tool results in context",
      steps: [
        {
          id: "mcp-std-1",
          shortLabel: "Search catalog",
          label: "Round 1 · Model searches catalog for Linear and Stripe tools",
          detail: "Extra turn just to discover schemas before issuing the first real query.",
          kind: "model",
          contextDeltaKb: 8,
        },
        {
          id: "mcp-std-2",
          shortLabel: "50 issues",
          label: "Round 2 · Model calls linear__list_issues",
          detail: "50 full issue objects with descriptions and metadata (92 KB) enter context.",
          kind: "tool",
          contextDeltaKb: 92,
        },
        {
          id: "mcp-std-3",
          shortLabel: "50 billing calls",
          label: "Round 3 · Model issues 50 stripe__get_customer calls",
          detail: "50 billing payloads (140 KB) fill the context window before sorting.",
          kind: "tool",
          contextDeltaKb: 140,
        },
        {
          id: "mcp-std-4",
          shortLabel: "Sort & reply",
          label: "Round 4 · Model sorts in tokens and writes final answer",
          detail: "240 KB of raw JSON crosses the model boundary for a 5-row answer.",
          kind: "result",
        },
      ],
    },
    codeMode: {
      roundTrips: 2,
      upfrontSchemas: "0 MCP upfront · search()",
      contextPayloadKb: 0.9,
      approvalsOrWaits: "OAuth sign-in pauses mid-script if needed",
      keptInMemoryKb: 239.1,
      steps: [
        {
          id: "mcp-cm-1",
          shortLabel: "Emit JS",
          label: "Round 1 · Model writes one search + join + sort script",
          detail: "No MCP schemas clutter the prompt until search() pulls exact signatures.",
          kind: "model",
          activeLines: [1],
        },
        {
          id: "mcp-cm-2",
          shortLabel: "Join 50 records",
          label: "QuickJS · Fetch 50 issues and enrich with Stripe MRR",
          detail: "Raw JSON outputs (skipping toModelOutput) validate against outputSchema.",
          kind: "runtime",
          memoryNote: "239.1 KB filtered in QuickJS memory",
          activeLines: [2, 3, 4, 5, 6, 7, 8],
        },
        {
          id: "mcp-cm-3",
          shortLabel: "Return top 5",
          label: "Return top 5 · 0.9 KB sorted summary enters context",
          detail: "Exact numeric sorting runs in JavaScript rather than token prediction.",
          kind: "result",
          contextDeltaKb: 0.9,
          activeLines: [9],
        },
        {
          id: "mcp-cm-4",
          shortLabel: "Final reply",
          label: "Round 2 · Model presents the top 5 bugs",
          detail: "2 inference passes total with structured, deterministic ranking.",
          kind: "model",
          activeLines: [9],
        },
      ],
    },
  },
  {
    id: "batch-triage",
    label: "Batch subagent fan-out",
    prompt:
      "Classify 18 incoming support tickets by urgency using a fast subagent model and summarize only P0 escalations.",
    summary:
      "Fans out 18 structured child-agent calls in Promise.all and returns only the escalated items.",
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
      approvalsOrWaits: "18 task receipts and wake-up turns",
      steps: [
        {
          id: "tri-std-1",
          shortLabel: "Fetch 18 tickets",
          label: "Round 1 · Model fetches 18 full ticket threads",
          detail: "All 18 ticket bodies (76 KB) enter the root conversation.",
          kind: "tool",
          contextDeltaKb: 76,
        },
        {
          id: "tri-std-2",
          shortLabel: "Start 18 tasks",
          label: "Round 2 · Model emits 18 agent tool calls",
          detail: "Each call returns a background task receipt into the root context.",
          kind: "model",
          contextDeltaKb: 10,
        },
        {
          id: "tri-std-3",
          shortLabel: "18 replies",
          label: "Round 3 · 18 task.result messages wake the root model",
          detail: "Every child reply (including non-P0 tickets) enters the root context.",
          kind: "park",
          contextDeltaKb: 26,
        },
        {
          id: "tri-std-4",
          shortLabel: "Filter & reply",
          label: "Round 4 · Root model filters and summarizes P0 tickets",
          detail: "112 KB passed through the root model for 2 escalations.",
          kind: "result",
        },
      ],
    },
    codeMode: {
      roundTrips: 2,
      upfrontSchemas: "workflow + agent({ models })",
      contextPayloadKb: 0.6,
      approvalsOrWaits: "1 durable wait for all 18 children",
      keptInMemoryKb: 111.4,
      steps: [
        {
          id: "tri-cm-1",
          shortLabel: "Emit JS",
          label: "Round 1 · Model submits fan-out/fan-in program",
          detail: "Routes classification to a cheaper model key while keeping root context clean.",
          kind: "model",
          activeLines: [1],
        },
        {
          id: "tri-cm-2",
          shortLabel: "18x subagents",
          label: "Durable park · 18 child sessions run in parallel",
          detail: "Program parks at zero compute until all 18 structured replies finish.",
          kind: "park",
          memoryNote: "111.4 KB of tickets and replies kept out of root context",
          activeLines: [2, 3, 4, 5, 6, 7, 8, 9, 10],
        },
        {
          id: "tri-cm-3",
          shortLabel: "Return P0s",
          label: "Resume & filter · Only 2 P0 escalations return",
          detail: "Each child output is validated against outputSchema before filtering.",
          kind: "result",
          contextDeltaKb: 0.6,
          activeLines: [11],
        },
        {
          id: "tri-cm-4",
          shortLabel: "Final reply",
          label: "Round 2 · Root model writes escalation brief",
          detail: "2 inference passes total; no task receipt clutter in conversation history.",
          kind: "model",
          activeLines: [11],
        },
      ],
    },
  },
];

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
  readonly kind: "workflow" | "search" | "tool" | "connection" | "agent";
  readonly status: TraceSpanStatus;
  readonly note?: string;
}

export interface LifecycleStateNode {
  readonly id: string;
  readonly phaseTitle: string;
  readonly runtimeBadge: string;
  readonly runtimeTone: "neutral" | "parked" | "success" | "warning" | "error";
  readonly explanation: string;
  readonly activeLines: readonly number[];
  readonly lineBadges?: Readonly<
    Record<
      number,
      {
        label: string;
        tone: "completed" | "parked" | "replayed" | "abandoned" | "rejected" | "steered";
      }
    >
  >;
  readonly continuationNote?: string;
  readonly traceSpans: readonly LifecycleTraceSpan[];
  readonly outputJson?: string;
  readonly actions?: readonly {
    readonly label: string;
    readonly nextStateId: string;
    readonly primary?: boolean;
  }[];
}

export interface LifecycleScenario {
  readonly id: string;
  readonly label: string;
  readonly shortGoal: string;
  readonly codeLines: readonly string[];
  readonly initialStateId: string;
  readonly states: Readonly<Record<string, LifecycleStateNode>>;
}

export const codeModeLifecycleScenarios: readonly LifecycleScenario[] = [
  {
    id: "batched-approval",
    label: "Batched Promise.all",
    shortGoal:
      "Two approval-gated tools and a subagent pause in one batch, hold zero compute, and resume on the exact await line—even if one call is denied inside .catch().",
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
        phaseTitle: "Parked on batched approvals and subagent",
        runtimeBadge: "Parked · 0 compute held",
        runtimeTone: "parked",
        explanation:
          "Line 1 finished inline. Inside Promise.all, eve batched both approval-gated tools into one human prompt while dispatching the subagent, then froze the QuickJS VM into a signed continuation.",
        activeLines: [2, 3, 5, 6],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          3: { label: "awaiting approval", tone: "parked" },
          5: { label: "awaiting approval", tone: "parked" },
          6: { label: "child running", tone: "parked" },
        },
        continuationNote:
          "Signed continuation saved in durable turn state (survives restarts and redeploys; up to 8 MiB).",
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
          },
          {
            id: "call-1/2",
            label: "gated_deploy",
            kind: "tool",
            status: "parked",
            note: "approval prompt",
          },
          {
            id: "call-1/3",
            label: "rotate_webhook_secret",
            kind: "tool",
            status: "parked",
            note: "approval prompt",
          },
          {
            id: "call-1/4",
            label: "release-note",
            kind: "agent",
            status: "running",
            note: "child session",
          },
        ],
        actions: [
          { label: "Approve both", nextStateId: "approved-both", primary: true },
          { label: "Deny gated_deploy", nextStateId: "denied-one" },
        ],
      },
      "approved-both": {
        id: "approved-both",
        phaseTitle: "Resumed from continuation and completed",
        runtimeBadge: "Completed · 1 turn",
        runtimeTone: "success",
        explanation:
          "Both approved tools and the child session finished. eve restored the QuickJS VM at line 7 with all three resolved values—line 1 never re-ran—and returned one JSON payload to the model.",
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
          },
          { id: "call-1/2", label: "gated_deploy", kind: "tool", status: "completed" },
          { id: "call-1/3", label: "rotate_webhook_secret", kind: "tool", status: "completed" },
          { id: "call-1/4", label: "release-note", kind: "agent", status: "completed" },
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
        actions: [{ label: "Reset scenario", nextStateId: "parked" }],
      },
      "denied-one": {
        id: "denied-one",
        phaseTitle: "Denial caught in JavaScript; program still finishes",
        runtimeBadge: "Completed · 1 rejected",
        runtimeTone: "warning",
        explanation:
          "Denying gated_deploy rejected its promise with a catchable ToolError. The program handled it inside .catch(), kept the approved key rotation and subagent note, and reported the rejected count in calls.",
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
          },
          {
            id: "call-1/2",
            label: "gated_deploy",
            kind: "tool",
            status: "rejected",
            note: "caught in JS",
          },
          { id: "call-1/3", label: "rotate_webhook_secret", kind: "tool", status: "completed" },
          { id: "call-1/4", label: "release-note", kind: "agent", status: "completed" },
        ],
        outputJson: `{
  "result": {
    "count": 14,
    "deploy": { "skipped": true, "reason": "Tool execution denied." },
    "rotation": { "rotated": true },
    "note": "14 catalog items verified."
  },
  "calls": { "completed": 3, "rejected": 1 },
  "notCompleted": [{ "tool": "gated_deploy", "outcome": "rejected" }]
}`,
        actions: [
          { label: "Try approving both", nextStateId: "approved-both", primary: true },
          { label: "Reset scenario", nextStateId: "parked" },
        ],
      },
    },
  },
  {
    id: "oauth-signin",
    label: "Mid-program OAuth",
    shortGoal:
      "When a connected MCP or OpenAPI tool requires user OAuth midway through a script, eve pauses the VM for sign-in and resumes without losing prior work.",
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
          "Line 1 resolved locally. On line 2, the Linear connection returned an authorization challenge. eve froze the QuickJS state, kept repo in memory inside the continuation, and asked the user to sign in.",
        activeLines: [2],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          2: { label: "awaiting OAuth", tone: "parked" },
        },
        continuationNote:
          "Credentials stay in the app runtime—the QuickJS program never sees OAuth tokens.",
        traceSpans: [
          {
            id: "call-1",
            label: "workflow",
            kind: "workflow",
            status: "parked",
            note: "sign-in pause",
          },
          { id: "call-1/1", label: "get_repo_config", kind: "tool", status: "completed" },
          {
            id: "call-1/2",
            label: "linear__list_issues",
            kind: "connection",
            status: "parked",
            note: "OAuth needed",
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
          "After the user finished OAuth, eve executed linear__list_issues with the fresh token, resumed the VM at line 3, filtered issues in JS, and returned only the urgent titles.",
        activeLines: [3, 4],
        lineBadges: {
          1: { label: "completed", tone: "completed" },
          2: { label: "completed", tone: "completed" },
          4: { label: "returned", tone: "completed" },
        },
        traceSpans: [
          { id: "call-1", label: "workflow", kind: "workflow", status: "completed" },
          { id: "call-1/1", label: "get_repo_config", kind: "tool", status: "completed" },
          {
            id: "call-1/2",
            label: "linear__list_issues",
            kind: "connection",
            status: "completed",
            note: "authenticated",
          },
        ],
        outputJson: `{
  "result": {
    "team": "ENG",
    "urgent": ["Checkout timeout on Safari", "Webhook retry storm"]
  },
  "calls": { "completed": 2 }
}`,
        actions: [{ label: "Reset scenario", nextStateId: "signin-parked" }],
      },
    },
  },
  {
    id: "crash-replay",
    label: "Crash & replay",
    shortGoal:
      "If the worker crashes mid-program, eve replays completed calls from recorded output, marks in-flight calls abandoned instead of blindly re-running them, and finishes without regenerating the script.",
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
          "Line 1 (call-1/1) already recorded its completed output. Line 4 (call-1/2) has started executing an external reminder email when the worker process dies.",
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
          },
          {
            id: "call-1/2",
            label: "billing__send_reminder",
            kind: "connection",
            status: "running",
            note: "in flight",
          },
          { id: "call-1/3", label: "audit__record", kind: "tool", status: "pending" },
        ],
        actions: [{ label: "Simulate process crash", nextStateId: "crashed", primary: true }],
      },
      crashed: {
        id: "crashed",
        phaseTitle: "Process crashed before checkpoint",
        runtimeBadge: "Interrupted · recovering",
        runtimeTone: "error",
        explanation:
          "The model step already saved the program source before execution started, so recovery does not call the model again. eve scans the recorded call events from the interrupted attempt.",
        activeLines: [4],
        lineBadges: {
          1: { label: "recorded output", tone: "replayed" },
          4: { label: "started, unfinished", tone: "abandoned" },
        },
        continuationNote:
          "Deterministic IDs (call-1/1, call-1/2, call-1/3) let eve distinguish completed, started, and unstarted calls.",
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
          },
          {
            id: "call-1/2",
            label: "billing__send_reminder",
            kind: "connection",
            status: "abandoned",
            note: "unknown effect",
          },
          {
            id: "call-1/3",
            label: "audit__record",
            kind: "tool",
            status: "pending",
            note: "never started",
          },
        ],
        actions: [{ label: "Recover & replay step", nextStateId: "replayed", primary: true }],
      },
      replayed: {
        id: "replayed",
        phaseTitle: "Recovered safely without duplicating side effects",
        runtimeBadge: "Completed · replayed",
        runtimeTone: "success",
        explanation:
          "On retry, call-1/1 replayed its recorded invoice without hitting Billing again. call-1/2 rejected as abandoned so the reminder was not sent twice; the catch block recorded the ambiguity, and unstarted call-1/3 ran normally.",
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
            note: "0 extra model turns",
          },
          {
            id: "call-1/1",
            label: "billing__get_invoice",
            kind: "connection",
            status: "replayed",
            note: "not re-run",
          },
          {
            id: "call-1/2",
            label: "billing__send_reminder",
            kind: "connection",
            status: "abandoned",
            note: "caught in JS",
          },
          {
            id: "call-1/3",
            label: "audit__record",
            kind: "tool",
            status: "completed",
            note: "ran once",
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
  "calls": { "completed": 2, "abandoned": 1 }
}`,
        actions: [{ label: "Reset scenario", nextStateId: "running-before-crash" }],
      },
    },
  },
  {
    id: "steering",
    label: "User steering",
    shortGoal:
      "When a user sends a new message while a code-mode program is running or parked, eve stops the program cleanly and hands control back to the model.",
    codeLines: [
      'const regions = ["us-east", "eu-west", "ap-south"];',
      "const reports = await Promise.all(",
      '  regions.map((r) => ctx.agent("region-auditor", { message: `Audit ${r}` }))',
      ");",
      "return { reports };",
    ],
    initialStateId: "waiting-agents",
    states: {
      "waiting-agents": {
        id: "waiting-agents",
        phaseTitle: "Parked waiting on 3 regional subagents",
        runtimeBadge: "Parked · 3 child sessions",
        runtimeTone: "parked",
        explanation:
          "One regional subagent has already finished while two are still working. Before they finish, the user realizes they only need eu-west.",
        activeLines: [2, 3, 4],
        lineBadges: {
          3: { label: "1 done, 2 running", tone: "parked" },
        },
        traceSpans: [
          { id: "call-1", label: "workflow", kind: "workflow", status: "parked" },
          { id: "call-1/1", label: "region-auditor (us-east)", kind: "agent", status: "completed" },
          { id: "call-1/2", label: "region-auditor (eu-west)", kind: "agent", status: "running" },
          { id: "call-1/3", label: "region-auditor (ap-south)", kind: "agent", status: "running" },
        ],
        actions: [
          {
            label: 'Send message: "Stop — only audit eu-west"',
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
          "eve detects the steering signal, withdraws pending waits, ends the program with a clear error message plus completed counts, and lets the model immediately respond to the updated request.",
        activeLines: [2, 3],
        lineBadges: {
          3: { label: "steered", tone: "steered" },
        },
        traceSpans: [
          {
            id: "call-1",
            label: "workflow",
            kind: "workflow",
            status: "interrupted",
            note: "stopped early",
          },
          { id: "call-1/1", label: "region-auditor (us-east)", kind: "agent", status: "completed" },
          {
            id: "call-1/2",
            label: "region-auditor (eu-west)",
            kind: "agent",
            status: "interrupted",
            note: "cancelled",
          },
          {
            id: "call-1/3",
            label: "region-auditor (ap-south)",
            kind: "agent",
            status: "interrupted",
            note: "cancelled",
          },
        ],
        outputJson: `{
  "error": "Stopped early because a new message arrived. Calls that completed before this are not undone.",
  "calls": { "completed": 1, "interrupted": 2 }
}`,
        actions: [{ label: "Reset scenario", nextStateId: "waiting-agents" }],
      },
    },
  },
];

export type MatrixCategory = "all" | "durability" | "composition" | "safety";

export interface HarnessComparisonRow {
  readonly id: string;
  readonly category: Exclude<MatrixCategory, "all">;
  readonly capability: string;
  readonly standardLoop: string;
  readonly ephemeralCodeMode: string;
  readonly eveCodeMode: string;
  readonly eveDetail: string;
}

export const codeModeHarnessComparison: readonly HarnessComparisonRow[] = [
  {
    id: "round-trips",
    category: "composition",
    capability: "Multi-step loops & filtering",
    standardLoop: "1 round-trip per hop; raw payloads enter context",
    ephemeralCodeMode: "1 script; intermediate data stays in VM",
    eveCodeMode: "1 durable script; up to 1,024 calls",
    eveDetail:
      "Inside QuickJS memory, JavaScript loops, maps, filters, and joins raw JSON payloads up to 4 MiB per call while returning only a compact summary (truncated over 10,000 estimated tokens).",
  },
  {
    id: "discovery",
    category: "composition",
    capability: "Large MCP & OpenAPI catalogs",
    standardLoop: "Upfront schemas or extra search turns",
    ephemeralCodeMode: "Progressive search inside script",
    eveCodeMode: "On-demand search() with TS signatures",
    eveDetail:
      "Deferred tools, MCP servers, and OpenAPI connections stay out of the prompt until search({ query }) resolves their flat catalog names and TypeScript input/output signatures.",
  },
  {
    id: "durable-pauses",
    category: "durability",
    capability: "Zero-compute pauses",
    standardLoop: "Often holds open requests or workers",
    ephemeralCodeMode: "Stateless isolates time out across waits",
    eveCodeMode: "Signed continuation parks up to 365 days",
    eveDetail:
      "When a program awaits an approval, OAuth sign-in, workflow tool, or child subagent, eve saves a signed VM continuation (up to 8 MiB) in durable turn state and releases compute until the wait finishes.",
  },
  {
    id: "parallel-approvals",
    category: "durability",
    capability: "Parallel Promise.all approvals",
    standardLoop: "Separate turns for tools, waits, and agents",
    ephemeralCodeMode: "Often limited to sequential calls on pause",
    eveCodeMode: "Batched approvals & sign-ins in Promise.all",
    eveDetail:
      "Concurrent gated calls inside Promise.all surface as one batched approval prompt. Approved calls execute and denied calls reject with a catchable ToolError inside JavaScript.",
  },
  {
    id: "crash-recovery",
    category: "durability",
    capability: "Mid-program crash recovery",
    standardLoop: "Re-runs the model or loses loop progress",
    ephemeralCodeMode: "Whole script fails; risks duplicate writes",
    eveCodeMode: "Replays completed calls; marks in-flight abandoned",
    eveDetail:
      "Every nested call gets a deterministic ID (<callId>/<index>). On retry after a crash, completed calls return recorded outputs without re-executing, and started-but-unsettled calls throw an abandoned error.",
  },
  {
    id: "subagents",
    category: "composition",
    capability: "Subagent fan-out",
    standardLoop: "Each child emits a receipt and wakes root",
    ephemeralCodeMode: "Tools and HTTP connectors only",
    eveCodeMode: "ctx.agent() fan-out with outputSchema",
    eveDetail:
      "Call up to maxSubagents (default 100, cap 128) child agents via ctx.agent(name, { message, outputSchema?, model? }) inside Promise.all alongside ordinary and MCP tools.",
  },
  {
    id: "schemas",
    category: "safety",
    capability: "Raw JSON & outputSchema",
    standardLoop: "Model reads formatted toModelOutput text",
    ephemeralCodeMode: "Untyped stdout or manual checks",
    eveCodeMode: "Raw JSON validated against outputSchema",
    eveDetail:
      "Code mode bypasses toModelOutput so JavaScript reads structured JSON directly. Declared outputSchema definitions on direct, MCP, and 2xx OpenAPI tools are enforced at runtime, throwing InvalidToolOutput on mismatch.",
  },
  {
    id: "isolation-portability",
    category: "safety",
    capability: "Isolation & portability",
    standardLoop: "Runs tools directly in app runtime",
    ephemeralCodeMode: "Often tied to one cloud isolate or local CLI",
    eveCodeMode: "Bundled QuickJS-WASM; Vercel or Postgres",
    eveDetail:
      "Programs execute inside a vendored QuickJS-WASM runtime with no fetch, filesystem, timers, imports, or secret access—zero extra infrastructure to configure, and identical behavior on Vercel and self-hosted deployments.",
  },
  {
    id: "observability",
    category: "safety",
    capability: "Nested traces & steering",
    standardLoop: "Flat tool spans per step",
    ephemeralCodeMode: "Opaque script blob; hard to interrupt",
    eveCodeMode: "Nested Agent Runs / eve traces + steering",
    eveDetail:
      "Every inner call emits standard call.requested and call.settled events parented to the outer workflow call, nesting cleanly in Agent Runs and eve traces while keeping channel typing indicators quiet.",
  },
];

export function renderCodeModeLoopCompareMarkdown(): string {
  return codeModeLoopScenarios
    .map((scenario) =>
      [
        `#### ${scenario.label}`,
        "",
        `Prompt: "${scenario.prompt}"`,
        "",
        `- **Standard tool loop**: ${scenario.standard.roundTrips} model round-trips, ~${scenario.standard.contextPayloadKb} KB entering model context (${scenario.standard.upfrontSchemas}; ${scenario.standard.approvalsOrWaits}).`,
        `- **eve Code Mode**: ${scenario.codeMode.roundTrips} model round-trips, ~${scenario.codeMode.contextPayloadKb} KB entering model context (${scenario.codeMode.keptInMemoryKb} KB filtered in QuickJS memory; ${scenario.codeMode.upfrontSchemas}; ${scenario.codeMode.approvalsOrWaits}).`,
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
      return [`#### ${scenario.label}`, "", scenario.shortGoal, "", ...states].join("\n");
    })
    .join("\n\n");
}

export function renderCodeModeHarnessMatrixMarkdown(): string {
  const header =
    "| Capability | Standard loop | Stateless runner | eve Code Mode |\n| --- | --- | --- | --- |";
  const rows = codeModeHarnessComparison.map(
    (row) =>
      `| ${row.capability} | ${row.standardLoop} | ${row.ephemeralCodeMode} | ${row.eveCodeMode} |`,
  );
  return [header, ...rows].join("\n");
}
