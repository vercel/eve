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
  viewBox: "0 0 1396 594",
  defaultSelected: "wf-workers",
  legend: [
    { label: "Sync / wake / vb", tone: "accent" },
    { label: "Sandbox tool", tone: "sandbox" },
    { label: "PR / review / merge", tone: "done" },
    { label: "Operator control", tone: "hitl", dashed: true },
    { label: "Multiple sessions", tone: "stack" },
  ],
  zones: [
    { x: 16, y: 174, w: 212, h: 222, label: "Intake Sources", tone: "outer" },
    { x: 274, y: 174, w: 220, h: 158, label: "Vercel Board", tone: "outer" },
    { x: 562, y: 34, w: 244, h: 116, label: "Vercel Compute", tone: "compute" },
    { x: 868, y: 34, w: 228, h: 116, label: "Vercel AI Gateway", tone: "workflows" },
    { x: 562, y: 174, w: 244, h: 158, label: "Vercel Workflow", tone: "workflows" },
    { x: 868, y: 174, w: 228, h: 112, label: "Vercel Observability", tone: "workflows" },
    { x: 868, y: 320, w: 228, h: 126, label: "Vercel Sandbox", tone: "sandbox" },
    { x: 1142, y: 70, w: 238, h: 370, label: "PR Checks & Merge", tone: "done" },
    { x: 274, y: 458, w: 556, h: 118, label: "Operators & External Agents", tone: "hitl" },
  ],
  nodes: [
    {
      id: "gh-issues",
      title: "GitHub",
      sub: "Issues, PRs & reviews",
      badge: "one-way · no forks",
      x: 32,
      y: 206,
      w: 180,
      h: 72,
      summary:
        "Syncs repository issues, pull requests, and reviews one-way into per-repo Board channels without leaking internal Board notes back to GitHub. Filters out fork PRs and the factory's own PRs.",
      meta: "@vercel/board/sync-github · Connect",
    },
    {
      id: "slack",
      title: "Slack",
      sub: "Mirrored repo channels",
      badge: "two-way sync",
      x: 32,
      y: 304,
      w: 180,
      h: 72,
      summary:
        "Mirrors each repo's Board channel (and the factory's /rsi channel) with Slack in both directions so teammates can talk to the agent where they already work.",
      meta: "@vercel/board/sync-slack · Connect",
    },
    {
      id: "board-queue",
      title: "Board Channels",
      sub: "Per-repo & /rsi threads",
      badge: "threads · schedules · tasks",
      x: 290,
      y: 222,
      w: 188,
      h: 78,
      summary:
        "Managed Vercel Board channels (project-<name>/<repo> and /rsi) keeping threads, files, scheduled check-ins, and optional single-holder tasks with zero app-owned storage.",
      meta: "@vercel/board · managed API",
    },
    {
      id: "compute-gateway",
      title: "Next.js App + eve",
      sub: "Fluid Compute",
      badge: "/api/board · /eve/v1 · /board",
      x: 578,
      y: 64,
      w: 212,
      h: 72,
      summary:
        "One Next.js app mounting Board sync and watchers at /api/board, eve at /eve/v1, the setup launcher at /, and @vercel/board/inspect at /board behind Deployment Protection.",
      meta: "Trusted Sources OIDC · no bypass secret",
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
      id: "wf-workers",
      title: "Thread Sessions",
      sub: "1 session / thread",
      badge: "triage · code · PR · check-in",
      x: 578,
      y: 222,
      w: 204,
      h: 78,
      stacked: true,
      summary:
        "Board's watcher wakes one durable eve session per thread (operationId: thread-<id>, deduped by event cursor). The agent reads and replies via vb, verifies GitHub write permissions server-side, works in a sandbox, and schedules follow-up check-ins.",
      meta: "One durable session per Board thread",
    },
    {
      id: "agent-runs",
      title: "Agent Runs",
      sub: "Session traces (beta)",
      badge: "OTel traces · 100% rule",
      x: 884,
      y: 202,
      w: 196,
      h: 72,
      summary:
        "Inspect session traces in Vercel Observability, including model and tool calls. Set a 100% sampling rule on the project with vercel traces config set 100.",
      meta: "Team beta · optional custom OTel sink",
    },
    {
      id: "sandbox",
      title: "Vercel Sandbox",
      sub: "Per-session microVM",
      badge: "deny-all + policy tokens",
      x: 884,
      y: 348,
      w: 188,
      h: 72,
      stacked: true,
      summary:
        "Runs builds, tests, and browser demos in a per-session microVM with deny-all egress. Real repo-scoped GitHub tokens (read-only for unverified GitHub users) and per-channel service keys live only in the sandbox network policy, and git push signs commits through GitHub's API.",
      meta: "Per-thread repo scope · API-signed git",
    },
    {
      id: "gh-prs",
      title: "Pull Request",
      sub: "GitHub PR & CI",
      badge: "API-signed commits & CI",
      x: 1158,
      y: 106,
      w: 206,
      h: 72,
      summary:
        "Thread sessions push feature branches via GitHub's Git Data API (GitHub-verified signed commits) and open PRs with screenshots or narrated demos; scheduled check-ins follow CI.",
      meta: "Never pushes to default branch",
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
      title: "Team Review & Merge",
      sub: "Human direction & merge",
      badge: "branch protection",
      x: 1158,
      y: 346,
      w: 206,
      h: 72,
      summary:
        "Team members review diffs or redirect the agent in the thread to fix, mark ready, merge, or close, bounded by repository branch protection and verified write permissions.",
      meta: "Repository merge policy",
    },
    {
      id: "cli-agents",
      title: "External Agents",
      sub: "claude · codex · vb CLI",
      badge: "Board CLI & tasks",
      x: 290,
      y: 486,
      w: 204,
      h: 72,
      stacked: true,
      summary:
        "Coding agents and teammates join the same Board via npx @vercel/board inspect or vb, collaborating in threads or claiming optional Board tasks.",
      meta: "Shared Board & CLI",
    },
    {
      id: "board-console",
      title: "Board Inspector & /",
      sub: "Built-in /board & launcher",
      badge: "inspect · onboard · steer",
      x: 578,
      y: 486,
      w: 236,
      h: 72,
      summary:
        "Serves @vercel/board/inspect at /board and a setup/overview launcher at / (with a markdown view for agents to self-configure or onboard repos), all behind Deployment Protection.",
      meta: "Zero custom console code",
    },
  ],
  edges: [
    { path: "M212 242 L290 242", label: "one-way", lx: 251, ly: 230, tone: "accent" },
    {
      path: "M212 340 L250 340 L250 278 L290 278",
      label: "two-way",
      lx: 250,
      ly: 356,
      tone: "accent",
      both: true,
    },
    { path: "M384 222 L384 100 L578 100", label: "wake (OIDC)", lx: 482, ly: 89, tone: "accent" },
    { path: "M720 136 L720 222", label: "dispatch", lx: 758, ly: 162, tone: "accent" },
    {
      path: "M578 261 L478 261",
      label: "vb read / reply",
      lx: 528,
      ly: 249,
      tone: "accent",
      both: true,
    },
    { path: "M782 232 L824 232 L824 100 L884 100", label: "LLM", lx: 824, ly: 88, tone: "accent" },
    { path: "M782 256 L884 256", label: "traces", lx: 854, ly: 245, tone: "accent", dashed: true },
    {
      path: "M720 308 L720 384 L884 384",
      label: "code & tests",
      lx: 804,
      ly: 374,
      tone: "sandbox",
      both: true,
    },
    {
      path: "M782 290 L836 290 L836 303 L1116 303 L1116 142 L1158 142",
      label: "signed PR",
      lx: 984,
      ly: 296,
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
      path: "M384 486 L384 300",
      label: "vb CLI",
      lx: 424,
      ly: 400,
      tone: "accent",
      dashed: true,
      both: true,
    },
    {
      path: "M578 522 L532 522 L532 284 L478 284",
      label: "inspect · onboard · steer",
      lx: 532,
      ly: 438,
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
    { label: "Sync / wake / vb", tone: "accent" },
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
      title: "GitHub",
      sub: "Issues, PRs & reviews",
      badge: "one-way · no forks",
      x: 32,
      y: 78,
      w: 180,
      h: 72,
      summary:
        "Syncs repository issues, pull requests, and reviews one-way into per-repo Board channels without leaking internal notes back to GitHub. Filters out fork PRs and the factory's own PRs.",
      meta: "@vercel/board/sync-github",
    },
    {
      id: "sh-slack",
      title: "Slack",
      sub: "Mirrored repo channels",
      badge: "two-way sync",
      x: 32,
      y: 176,
      w: 180,
      h: 72,
      summary:
        "Mirrors per-repo Board channels and /rsi with Slack in both directions; add Linear or custom webhooks into the same Board as needed.",
      meta: "@vercel/board/sync-slack",
    },
    {
      id: "sh-board-svc",
      title: "Board (BYO Backend)",
      sub: "channels · schedules · tasks",
      badge: "BOARD_URL · watchers",
      x: 298,
      y: 78,
      w: 210,
      h: 72,
      summary:
        "Self-hosted Board mounted on your own API route (for example with @vercel/board/backend-postgres). Configure auth, watchers, timer runner, and scaling yourself.",
      meta: "Same @vercel/board SDK & CLI",
    },
    {
      id: "sh-eve",
      title: "Next.js + eve Server",
      sub: "HTTP · /eve/v1 · /board",
      badge: "webhooks · SSO",
      x: 544,
      y: 78,
      w: 242,
      h: 72,
      summary:
        "Runs eve routes, the setup launcher, and the /board Inspector behind your SSO. Enqueues durable per-thread workflow runs in Postgres world on Board wakes.",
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
        "Processes queued workflow jobs via Graphile Worker, verifies GitHub write permissions, reads and replies via vb, runs sandbox tools, and opens or reviews PRs.",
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
        "Backend storage for a self-hosted Board (such as PostgreSQL with a blob store for attachments and a timer runner for scheduled check-ins). Can also run on a separate database.",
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
        "Runs shell and file tools using Docker, hosted Vercel Sandbox, or a custom provider. Docker sandboxes omit Vercel Sandbox's network-policy header injection, so broker Git and service credentials separately.",
      meta: "Docker omits firewall transforms",
    },
    {
      id: "sh-prs",
      title: "Pull Request",
      sub: "GitHub PR & CI",
      badge: "API-signed commits & CI",
      x: 1158,
      y: 78,
      w: 206,
      h: 72,
      summary:
        "Workflow workers push branches and open pull requests on your Git host for CI and review.",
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
      title: "Team Review & Merge",
      sub: "Human direction & merge",
      badge: "branch protection",
      x: 1158,
      y: 318,
      w: 206,
      h: 72,
      summary:
        "Maintainers review diffs or redirect the agent in the thread, bounded by branch protection and verified repository write permissions.",
      meta: "Repository merge policy",
    },
    {
      id: "sh-cli",
      title: "External Agents",
      sub: "claude · codex · vb CLI",
      badge: "Board CLI & tasks",
      x: 282,
      y: 480,
      w: 210,
      h: 72,
      stacked: true,
      summary:
        "Coding agents and teammates point vb at your Board URL to collaborate in threads or claim optional Board tasks.",
      meta: "Shared Board & CLI",
    },
    {
      id: "sh-console",
      title: "Board Inspector & /",
      sub: "Built-in /board & launcher",
      badge: "inspect · onboard · steer",
      x: 536,
      y: 480,
      w: 260,
      h: 72,
      summary:
        "Built-in @vercel/board/inspect at /board and setup launcher at / behind your SSO to watch threads, steer sessions, and onboard repos.",
      meta: "Application-defined SSO",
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
    { path: "M212 114 L298 114", label: "one-way", lx: 248, ly: 103, tone: "accent" },
    {
      path: "M212 212 L244 212 L244 132 L298 132",
      label: "two-way",
      lx: 244,
      ly: 228,
      tone: "accent",
      both: true,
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
      label: "vb read / reply",
      lx: 472,
      ly: 196,
      tone: "accent",
      both: true,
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
      label: "signed PR",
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
      label: "vb CLI",
      lx: 252,
      ly: 438,
      tone: "accent",
      dashed: true,
      both: true,
    },
    {
      path: "M796 516 L824 516 L824 446 L1120 446 L1120 34 L665 34 L665 78",
      label: "inspect · onboard · steer",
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
