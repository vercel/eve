export interface ArchitectureLegendItem {
  readonly label: string;
  readonly tone: "default" | "accent" | "sandbox" | "done" | "hitl" | "pg" | "stack";
  readonly dashed?: boolean;
}

export interface ArchitectureZone {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly label: string;
  readonly tone: "outer" | "compute" | "workflows" | "sandbox" | "pg" | "hitl" | "done" | "diy";
}

export interface ArchitectureNode {
  readonly id: string;
  readonly title: string;
  readonly sub: string;
  readonly badge: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly stacked?: boolean;
  readonly summary: string;
  readonly meta: string;
}

export interface ArchitectureEdge {
  readonly path: string;
  readonly label: string;
  readonly lx: number;
  readonly ly: number;
  readonly tone: "default" | "accent" | "sandbox" | "done" | "hitl" | "pg";
  readonly dashed?: boolean;
  readonly both?: boolean;
  readonly hitlLabel?: boolean;
}

export interface ArchitectureDiagramConfig {
  readonly idPrefix: string;
  readonly ariaLabel: string;
  readonly viewBox: string;
  readonly defaultSelected: string;
  readonly legend: readonly ArchitectureLegendItem[];
  readonly zones: readonly ArchitectureZone[];
  readonly nodes: readonly ArchitectureNode[];
  readonly edges: readonly ArchitectureEdge[];
}

export const vercelCloudArchitecture: ArchitectureDiagramConfig = {
  idPrefix: "vc",
  ariaLabel: "Software factory topology on Vercel Cloud",
  viewBox: "0 0 1396 604",
  defaultSelected: "wf-fixes",
  legend: [
    { label: "Sync / dispatch / claim", tone: "accent" },
    { label: "Sandbox tool", tone: "sandbox" },
    { label: "PR / review / merge", tone: "done" },
    { label: "Operator control", tone: "hitl", dashed: true },
    { label: "Multiple sessions", tone: "stack" },
  ],
  zones: [
    { x: 16, y: 174, w: 212, h: 222, label: "Intake Sources", tone: "outer" },
    { x: 274, y: 174, w: 220, h: 266, label: "Vercel Board", tone: "outer" },
    { x: 562, y: 34, w: 244, h: 116, label: "Vercel Compute", tone: "compute" },
    { x: 868, y: 34, w: 228, h: 116, label: "Vercel AI Gateway", tone: "workflows" },
    { x: 562, y: 174, w: 244, h: 266, label: "Vercel Workflow", tone: "workflows" },
    { x: 868, y: 174, w: 228, h: 122, label: "Vercel Observability", tone: "workflows" },
    { x: 868, y: 310, w: 228, h: 130, label: "Vercel Sandbox", tone: "sandbox" },
    { x: 1142, y: 70, w: 238, h: 370, label: "PR Checks & Merge", tone: "done" },
    { x: 274, y: 462, w: 822, h: 122, label: "Operators & External Agents", tone: "hitl" },
  ],
  nodes: [
    {
      id: "gh-issues",
      title: "GitHub Issues",
      sub: "Repository issues",
      badge: "one-way intake",
      x: 32,
      y: 206,
      w: 180,
      h: 72,
      summary:
        "Copies repository issues into the internal triage channel without syncing internal Board notes back to GitHub.",
      meta: "Application-owned noSync boundary",
    },
    {
      id: "linear",
      title: "Linear",
      sub: "Tickets & projects",
      badge: "one-way intake",
      x: 32,
      y: 304,
      w: 180,
      h: 72,
      summary:
        "Copies Linear tickets into the same internal triage channel using stable source IDs without syncing internal notes back to Linear.",
      meta: "Application-owned noSync boundary",
    },
    {
      id: "board-triage",
      title: "triage",
      sub: "Board channel",
      badge: "internal diagnoses",
      x: 290,
      y: 206,
      w: 188,
      h: 72,
      summary:
        "Internal intake channel holding mirrored issues, triage labels, and private diagnoses.",
      meta: "Append-only Board channel",
    },
    {
      id: "board-work",
      title: "work",
      sub: "Board task queue",
      badge: "single-holder claims",
      x: 290,
      y: 346,
      w: 188,
      h: 72,
      summary:
        "Task queue holding ready work promoted by operators or policy. Board grants each task to one holder at a time; unfinished tasks return when claims lapse.",
      meta: "ready → claimed → blocked / completed",
    },
    {
      id: "compute-gateway",
      title: "eve Channels & API",
      sub: "Fluid Compute",
      badge: "webhooks · console",
      x: 578,
      y: 64,
      w: 212,
      h: 72,
      summary:
        "Receives channel webhooks and serves any optional operator UI. On a Board wake, eve fetches matching events using its own Board credentials.",
      meta: "Application-defined route auth",
    },
    {
      id: "ai-gateway",
      title: "AI Gateway",
      sub: "Model routing",
      badge: "project OIDC auth",
      x: 884,
      y: 64,
      w: 196,
      h: 72,
      summary:
        "Authenticates model requests on Vercel through project OIDC rather than static provider API keys.",
      meta: "Vercel AI Gateway",
    },
    {
      id: "wf-triage",
      title: "Triage Sessions",
      sub: "1 session / thread",
      badge: "labels & notes",
      x: 578,
      y: 206,
      w: 204,
      h: 72,
      stacked: true,
      summary:
        "A Board watch starts or resumes a session for its thread to classify the issue and write internal triage notes.",
      meta: "One session per watch and thread",
    },
    {
      id: "wf-fixes",
      title: "Worker Sessions",
      sub: "1 session / task",
      badge: "claim · test · PR",
      x: 578,
      y: 346,
      w: 204,
      h: 72,
      stacked: true,
      summary:
        "Claims a ready task from an approved owner, tests a proposed fix in Vercel Sandbox, and opens a draft PR.",
      meta: "Durable steps & operator steer hooks",
    },
    {
      id: "agent-runs",
      title: "Agent Runs",
      sub: "Session traces (beta)",
      badge: "sampled OTel traces",
      x: 884,
      y: 206,
      w: 196,
      h: 72,
      summary:
        "Inspect sampled session traces in Vercel Observability, including model and tool calls. Existing Vercel projects need a trace sampling rule.",
      meta: "Team beta · optional custom OTel sink",
    },
    {
      id: "sandbox",
      title: "Vercel Sandbox",
      sub: "Per-session microVM",
      badge: "configured egress",
      x: 884,
      y: 346,
      w: 188,
      h: 72,
      stacked: true,
      summary:
        "Runs builds and tests in a per-session microVM with configured egress allowlists. When idle compute stops, workspace files persist across turns.",
      meta: "Scoped Git credential broker",
    },
    {
      id: "gh-prs",
      title: "Draft Pull Request",
      sub: "GitHub PR & CI",
      badge: "diff & CI checks",
      x: 1158,
      y: 106,
      w: 206,
      h: 72,
      summary:
        "Worker sessions push branches and open draft pull requests where CI checks run against the proposed fix.",
      meta: "Branch protection prevents self-merge",
    },
    {
      id: "vercel-agent",
      title: "PR Review",
      sub: "Optional Vercel Agent",
      badge: "code & security checks",
      x: 1158,
      y: 226,
      w: 206,
      h: 72,
      summary:
        "Optional repository-level automated PR review (such as Vercel Agent Code & Security Review) flags bugs and security issues alongside CI.",
      meta: "Configured at the repository level",
    },
    {
      id: "human-merge",
      title: "Maintainer Approval",
      sub: "Human review & merge",
      badge: "required merge gate",
      x: 1158,
      y: 346,
      w: 206,
      h: 72,
      summary:
        "Maintainers review the diff and check results, then decide whether to approve and merge.",
      meta: "Repository merge policy",
    },
    {
      id: "cli-agents",
      title: "External Agents",
      sub: "claude · codex · CLI",
      badge: "Board CLI claims",
      x: 290,
      y: 490,
      w: 204,
      h: 72,
      stacked: true,
      summary:
        "Coding agents with Board access can claim ready tasks from the same queue through the Board CLI without colliding with eve workers.",
      meta: "Shared queue & work logs",
    },
    {
      id: "board-console",
      title: "Board Console",
      sub: "Optional operator UI",
      badge: "steer · assign · hold",
      x: 578,
      y: 490,
      w: 236,
      h: 72,
      summary:
        "Optional application-owned operator UI to inspect triage and active tasks, post internal steering notes, or hold and reopen work.",
      meta: "Application-defined operator auth",
    },
  ],
  edges: [
    { path: "M212 242 L290 242", label: "sync", lx: 251, ly: 230, tone: "accent" },
    {
      path: "M212 340 L250 340 L250 260 L290 260",
      label: "tickets",
      lx: 250,
      ly: 356,
      tone: "accent",
    },
    {
      path: "M384 278 L384 346",
      label: "promote",
      lx: 384,
      ly: 314,
      tone: "hitl",
      hitlLabel: true,
    },
    { path: "M384 206 L384 100 L578 100", label: "wake", lx: 482, ly: 89, tone: "accent" },
    { path: "M720 136 L720 206", label: "dispatch", lx: 758, ly: 162, tone: "accent" },
    {
      path: "M578 242 L478 242",
      label: "labels & notes",
      lx: 528,
      ly: 230,
      tone: "accent",
      dashed: true,
    },
    {
      path: "M578 382 L478 382",
      label: "claim / settle",
      lx: 528,
      ly: 370,
      tone: "accent",
      both: true,
    },
    { path: "M806 206 L844 206 L844 100 L884 100", label: "LLM", lx: 844, ly: 88, tone: "accent" },
    { path: "M806 242 L884 242", label: "traces", lx: 848, ly: 230, tone: "accent", dashed: true },
    {
      path: "M782 382 L884 382",
      label: "code & tests",
      lx: 836,
      ly: 402,
      tone: "sandbox",
      both: true,
    },
    {
      path: "M782 360 L822 360 L822 162 L1158 162",
      label: "draft PR",
      lx: 990,
      ly: 155,
      tone: "done",
    },
    {
      path: "M1261 178 L1261 226",
      label: "PR checks",
      lx: 1306,
      ly: 206,
      tone: "done",
      both: true,
    },
    { path: "M1261 298 L1261 346", label: "review", lx: 1302, ly: 326, tone: "done" },
    {
      path: "M384 490 L384 418",
      label: "CLI claim",
      lx: 428,
      ly: 452,
      tone: "accent",
      dashed: true,
    },
    {
      path: "M814 526 L1120 526 L1120 16 L684 16 L684 64",
      label: "steer · assign · hold",
      lx: 966,
      ly: 514,
      tone: "hitl",
      dashed: true,
    },
  ],
};

export const selfHostedArchitecture: ArchitectureDiagramConfig = {
  idPrefix: "sh",
  ariaLabel: "Self-hosted software factory topology with Postgres world",
  viewBox: "0 0 1396 594",
  defaultSelected: "pg-world",
  legend: [
    { label: "Sync / dispatch / claim", tone: "accent" },
    { label: "PostgreSQL state / queue", tone: "pg" },
    { label: "Sandbox tool", tone: "sandbox" },
    { label: "PR / review / merge", tone: "done" },
    { label: "Operator control", tone: "hitl", dashed: true },
    { label: "LLM / OTel export", tone: "default", dashed: true },
  ],
  zones: [
    { x: 16, y: 46, w: 212, h: 222, label: "Intake Sources", tone: "outer" },
    {
      x: 266,
      y: 16,
      w: 830,
      h: 424,
      label: "Your Infrastructure (Example Topology)",
      tone: "outer",
    },
    {
      x: 282,
      y: 46,
      w: 520,
      h: 232,
      label: "Your Compute (Containers · K8s · VMs)",
      tone: "compute",
    },
    { x: 282, y: 296, w: 520, h: 128, label: "PostgreSQL (Example Shared Instance)", tone: "pg" },
    { x: 830, y: 244, w: 250, h: 140, label: "Sandbox Provider", tone: "sandbox" },
    { x: 1142, y: 42, w: 238, h: 370, label: "PR Checks & Merge", tone: "done" },
    { x: 266, y: 454, w: 550, h: 124, label: "Operators & External Agents", tone: "hitl" },
    { x: 830, y: 454, w: 266, h: 124, label: "Observability Backend", tone: "diy" },
  ],
  nodes: [
    {
      id: "sh-gh-issues",
      title: "GitHub Issues",
      sub: "Repository issues",
      badge: "one-way intake",
      x: 32,
      y: 78,
      w: 180,
      h: 72,
      summary:
        "Copies repository issues into your internal triage channel without syncing internal notes back to GitHub.",
      meta: "Application-owned noSync boundary",
    },
    {
      id: "sh-linear",
      title: "Linear",
      sub: "Tickets & projects",
      badge: "one-way intake",
      x: 32,
      y: 176,
      w: 180,
      h: 72,
      summary:
        "Copies Linear tickets into your self-hosted triage channel using stable source IDs.",
      meta: "Application-owned noSync boundary",
    },
    {
      id: "sh-board-svc",
      title: "Board (BYO Backend)",
      sub: "triage · promote · work",
      badge: "BOARD_URL · claims",
      x: 298,
      y: 78,
      w: 210,
      h: 72,
      summary:
        "Self-hosted Board mounted on your own API route (for example with @vercel/board/backend-postgres). Configure auth, wakes, and scaling yourself.",
      meta: "Same @vercel/board SDK & CLI",
    },
    {
      id: "sh-eve",
      title: "eve Server",
      sub: "HTTP · Channels",
      badge: "webhooks · SSO",
      x: 544,
      y: 78,
      w: 242,
      h: 72,
      summary:
        "Runs eve HTTP routes and any optional operator UI behind your SSO. Enqueues workflow runs in Postgres world and fetches matching events on Board wakes.",
      meta: "Node service or container",
    },
    {
      id: "sh-workers",
      title: "Workflow Workers",
      sub: "1 session / thread",
      badge: "Graphile Worker",
      x: 544,
      y: 184,
      w: 234,
      h: 72,
      stacked: true,
      summary:
        "Processes queued workflow jobs via Graphile Worker, claims ready Board tasks, runs sandbox tools, and opens draft PRs.",
      meta: "Resumes from completed steps",
    },
    {
      id: "pg-board-db",
      title: "Board Storage",
      sub: "Postgres + blobs",
      badge: "tables · files · timers",
      x: 298,
      y: 332,
      w: 210,
      h: 72,
      summary:
        "Backend storage for a self-hosted Board (such as PostgreSQL with a blob store for attachments and a timer runner for schedules). Can also run on a separate database.",
      meta: "You manage backups & migrations",
    },
    {
      id: "pg-world",
      title: "Postgres World",
      sub: "@workflow/world-postgres",
      badge: "runs · steps · streams",
      x: 544,
      y: 332,
      w: 242,
      h: 72,
      summary:
        "Stores workflow runs, step results, pending input, and streams in PostgreSQL while Graphile Worker queues jobs that resume runs.",
      meta: "Selected via workflow.world in agent.ts",
    },
    {
      id: "sh-llm",
      title: "Model Provider",
      sub: "Gateway key or AI SDK",
      badge: "your API credentials",
      x: 846,
      y: 138,
      w: 212,
      h: 72,
      summary:
        "Calls Vercel AI Gateway with an API key or connects directly to any AI SDK model provider.",
      meta: "You manage provider keys & quotas",
    },
    {
      id: "sh-sandbox",
      title: "Sandbox Provider",
      sub: "Docker · Vercel · custom",
      badge: "shell & file tools",
      x: 846,
      y: 286,
      w: 210,
      h: 72,
      stacked: true,
      summary:
        "Runs shell and file tools using Docker, hosted Vercel Sandbox, or a custom provider you configure. Egress controls and credential brokering depend on the provider.",
      meta: "Docker omits firewall transforms",
    },
    {
      id: "sh-prs",
      title: "Draft Pull Request",
      sub: "GitHub PR & CI",
      badge: "diff & CI checks",
      x: 1158,
      y: 78,
      w: 206,
      h: 72,
      summary:
        "Workflow workers push branches and open draft pull requests on your Git host for CI and review.",
      meta: "Scoped Git App or token",
    },
    {
      id: "sh-review-gate",
      title: "PR Review",
      sub: "CI · SAST · optional",
      badge: "automated checks",
      x: 1158,
      y: 198,
      w: 206,
      h: 72,
      summary:
        "Run CI checks and optional automated PR review (such as Vercel Agent on GitHub or internal SAST checks) before human review.",
      meta: "Configured per repository",
    },
    {
      id: "sh-human-merge",
      title: "Maintainer Approval",
      sub: "Human review & merge",
      badge: "required merge gate",
      x: 1158,
      y: 318,
      w: 206,
      h: 72,
      summary:
        "Maintainers review the diff and check results, then decide whether to approve and merge.",
      meta: "Repository merge policy",
    },
    {
      id: "sh-cli",
      title: "External Agents",
      sub: "claude · codex · CLI",
      badge: "Board CLI claims",
      x: 282,
      y: 480,
      w: 210,
      h: 72,
      stacked: true,
      summary:
        "Coding agents with Board access point at your Board URL and claim tasks from the same queue through the Board CLI.",
      meta: "Shared queue & work logs",
    },
    {
      id: "sh-console",
      title: "Board Console",
      sub: "Optional operator UI",
      badge: "steer · assign · hold",
      x: 536,
      y: 480,
      w: 260,
      h: 72,
      summary:
        "Optional application-owned operator UI behind your SSO to inspect triage, post internal steering notes, or hold and reopen tasks.",
      meta: "Application-defined operator auth",
    },
    {
      id: "sh-otel",
      title: "OTel Destination",
      sub: "Your trace backend",
      badge: "configured exporter",
      x: 846,
      y: 480,
      w: 234,
      h: 72,
      summary:
        "Send eve traces to any OpenTelemetry-compatible backend you configure (for example Datadog, Honeycomb, or Grafana).",
      meta: "Standard OpenTelemetry export",
    },
  ],
  edges: [
    { path: "M212 114 L298 114", label: "issues", lx: 248, ly: 103, tone: "accent" },
    {
      path: "M212 212 L244 212 L244 132 L298 132",
      label: "tickets",
      lx: 244,
      ly: 228,
      tone: "accent",
    },
    { path: "M508 110 L544 110", label: "wake", lx: 526, ly: 98, tone: "accent" },
    { path: "M403 150 L403 332", label: "persist", lx: 370, ly: 246, tone: "pg", both: true },
    { path: "M544 134 L524 134 L524 368 L544 368", label: "enqueue", lx: 488, ly: 262, tone: "pg" },
    {
      path: "M665 264 L665 332",
      label: "poll / checkpoint",
      lx: 716,
      ly: 286,
      tone: "pg",
      both: true,
    },
    {
      path: "M544 218 L448 218 L448 150",
      label: "claim / label",
      lx: 472,
      ly: 196,
      tone: "accent",
    },
    {
      path: "M778 216 L830 216 L830 174 L846 174",
      label: "LLM",
      lx: 816,
      ly: 158,
      tone: "default",
      dashed: true,
    },
    {
      path: "M778 242 L818 242 L818 322 L846 322",
      label: "code & git",
      lx: 814,
      ly: 310,
      tone: "sandbox",
      both: true,
    },
    {
      path: "M778 194 L800 194 L800 114 L1158 114",
      label: "draft PR",
      lx: 996,
      ly: 102,
      tone: "done",
    },
    {
      path: "M778 256 L806 256 L806 404 L1024 404 L1024 480",
      label: "OTel traces",
      lx: 1062,
      ly: 432,
      tone: "default",
      dashed: true,
    },
    {
      path: "M1261 150 L1261 198",
      label: "PR checks",
      lx: 1306,
      ly: 178,
      tone: "done",
      both: true,
    },
    { path: "M1261 270 L1261 318", label: "review", lx: 1302, ly: 298, tone: "done" },
    {
      path: "M282 516 L252 516 L252 142 L298 142",
      label: "CLI claim",
      lx: 252,
      ly: 438,
      tone: "accent",
      dashed: true,
    },
    {
      path: "M796 516 L824 516 L824 446 L1120 446 L1120 34 L665 34 L665 78",
      label: "steer · assign · hold",
      lx: 892,
      ly: 24,
      tone: "hitl",
      dashed: true,
    },
  ],
};

function renderConfigMarkdown(heading: string, config: ArchitectureDiagramConfig): string {
  return [
    `### ${heading}`,
    "",
    ...config.nodes.map((node) => `- **${node.title}** (${node.sub}): ${node.summary}`),
  ].join("\n");
}

export function renderVercelCloudArchitectureMarkdown(): string {
  return renderConfigMarkdown("Vercel Cloud software factory topology", vercelCloudArchitecture);
}

export function renderSelfHostedArchitectureMarkdown(): string {
  return renderConfigMarkdown(
    "Self-hosted software factory topology with Postgres world and BYO Board backend",
    selfHostedArchitecture,
  );
}
