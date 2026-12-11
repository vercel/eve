export type DiagramIconId =
  | "github"
  | "slack"
  | "board"
  | "workflow"
  | "postgres"
  | "gateway"
  | "traces"
  | "sandbox"
  | "pr"
  | "review"
  | "merge"
  | "users"
  | "cli";

export interface DiagramCard {
  readonly icon: DiagramIconId;
  readonly title: string;
  readonly description: string;
  readonly code?: string;
}

export interface SoftwareFactoryTopology {
  readonly ariaLabel: string;
  readonly heading: string;
  readonly intake: readonly DiagramCard[];
  readonly intakeConnector: string;
  readonly board: {
    readonly title: string;
    readonly subtitle: string;
    readonly description: string;
    readonly collaborators: readonly DiagramCard[];
  };
  readonly wakeConnector: string;
  readonly runtime: {
    readonly title: string;
    readonly description: string;
    readonly primary: DiagramCard;
    readonly backing?: DiagramCard;
    readonly services: readonly DiagramCard[];
    readonly boundary: string;
    readonly sandbox: DiagramCard;
  };
  readonly prConnector: string;
  readonly mergeSteps: readonly DiagramCard[];
}

export const vercelCloudTopology: SoftwareFactoryTopology = {
  ariaLabel: "Software factory architecture on Vercel Cloud",
  heading: "Vercel Cloud software factory topology",
  intake: [
    {
      icon: "github",
      title: "GitHub",
      description: "Issues, PRs, and reviews sync one-way; fork and own PRs are skipped.",
      code: "@vercel/board/sync-github",
    },
    {
      icon: "slack",
      title: "Slack",
      description: "Repo channels and /rsi mirror in both directions.",
      code: "@vercel/board/sync-slack",
    },
  ],
  intakeConnector: "sync into per-repo channels",
  board: {
    title: "Vercel Board",
    subtitle: "Managed channels, schedules, and tasks",
    description:
      "Holds per-repo threads, attachments, self-scheduled check-ins, and optional single-holder tasks.",
    collaborators: [
      {
        icon: "users",
        title: "Board Inspector & launcher",
        description: "Mounted in the same app behind Deployment Protection.",
        code: "/board · /",
      },
      {
        icon: "cli",
        title: "External agents",
        description: "Teammates and coding agents join threads or claim tasks.",
        code: "vb CLI",
      },
    ],
  },
  wakeConnector: "watcher wakes /eve/v1 via project OIDC",
  runtime: {
    title: "Next.js app + eve",
    description: "Fluid Compute and Vercel Workflow",
    primary: {
      icon: "workflow",
      title: "Thread sessions",
      description:
        "One durable session per Board thread. Verifies GitHub write permission per turn, reads and replies with vb, and schedules check-ins.",
      code: "/api/board · /eve/v1",
    },
    services: [
      {
        icon: "gateway",
        title: "AI Gateway",
        description: "Model routing via project OIDC.",
      },
      {
        icon: "traces",
        title: "Agent Runs",
        description: "OTel session traces in Vercel Observability.",
      },
    ],
    boundary: "deny-all egress · tokens injected in network policy",
    sandbox: {
      icon: "sandbox",
      title: "Vercel Sandbox",
      description:
        "Per-session microVM for builds, tests, and browser demos. Repo-scoped GitHub tokens (read-only for unverified GitHub users) and service keys stay outside the sandbox.",
    },
  },
  prConnector: "GitHub API-signed push",
  mergeSteps: [
    {
      icon: "pr",
      title: "Pull request",
      description: "Signed commits, CI checks, and UI demo.",
    },
    {
      icon: "review",
      title: "Automated review",
      description: "Optional Vercel Agent code and security review.",
    },
    {
      icon: "merge",
      title: "Team merge",
      description: "Verified team direction and branch protection.",
    },
  ],
};

export const selfHostedTopology: SoftwareFactoryTopology = {
  ariaLabel: "Self-hosted software factory architecture with Postgres world",
  heading: "Self-hosted software factory topology with Postgres world and BYO Board backend",
  intake: [
    {
      icon: "github",
      title: "GitHub",
      description: "Issues, PRs, and reviews sync one-way; fork and own PRs are skipped.",
      code: "@vercel/board/sync-github",
    },
    {
      icon: "slack",
      title: "Slack",
      description: "Repo channels and /rsi mirror in both directions.",
      code: "@vercel/board/sync-slack",
    },
  ],
  intakeConnector: "sync into per-repo channels",
  board: {
    title: "Board (BYO Backend)",
    subtitle: "Self-hosted channels, schedules, and tasks",
    description:
      "Runs on your own API route with PostgreSQL, blob storage for files, and a timer runner for check-ins.",
    collaborators: [
      {
        icon: "users",
        title: "Board Inspector & launcher",
        description: "Served behind your SSO.",
        code: "/board · /",
      },
      {
        icon: "cli",
        title: "External agents",
        description: "Teammates and coding agents point vb at BOARD_URL.",
        code: "vb CLI",
      },
    ],
  },
  wakeConnector: "watcher wakes /eve/v1",
  runtime: {
    title: "Your compute + Postgres",
    description: "Containers, Kubernetes, or Node VMs",
    primary: {
      icon: "workflow",
      title: "eve server & workers",
      description:
        "Graphile Worker resumes one durable session per Board thread, verifies GitHub write permission, and replies via vb.",
      code: "/api/board · /eve/v1",
    },
    backing: {
      icon: "postgres",
      title: "Postgres World",
      description: "Stores workflow runs, step results, pending input, and streams in PostgreSQL.",
      code: "@workflow/world-postgres",
    },
    services: [
      {
        icon: "gateway",
        title: "Model provider",
        description: "AI Gateway via API key or a direct AI SDK provider.",
      },
      {
        icon: "traces",
        title: "OTel destination",
        description: "Exports eve traces to Datadog, Honeycomb, or Grafana.",
      },
    ],
    boundary: "credential broker · Docker omits network-policy token swap",
    sandbox: {
      icon: "sandbox",
      title: "Sandbox provider",
      description: "Docker, hosted Vercel Sandbox, or a custom provider for shell and file tools.",
    },
  },
  prConnector: "scoped Git push",
  mergeSteps: [
    {
      icon: "pr",
      title: "Pull request",
      description: "Branch push and CI checks on your Git host.",
    },
    {
      icon: "review",
      title: "Automated review",
      description: "Optional PR review or SAST checks.",
    },
    {
      icon: "merge",
      title: "Team merge",
      description: "Maintainer approval and branch protection.",
    },
  ],
};

function renderCardMarkdown(card: DiagramCard): string {
  const code = card.code ? ` (\`${card.code}\`)` : "";
  return `- **${card.title}**${code}: ${card.description}`;
}

function renderTopologyMarkdown(topology: SoftwareFactoryTopology): string {
  const lines = [
    `### ${topology.heading}`,
    "",
    ...topology.intake.map(renderCardMarkdown),
    `- **${topology.board.title}** (${topology.board.subtitle}): ${topology.board.description}`,
    ...topology.board.collaborators.map(renderCardMarkdown),
    renderCardMarkdown(topology.runtime.primary),
  ];
  if (topology.runtime.backing) {
    lines.push(renderCardMarkdown(topology.runtime.backing));
  }
  lines.push(
    ...topology.runtime.services.map(renderCardMarkdown),
    renderCardMarkdown(topology.runtime.sandbox),
    ...topology.mergeSteps.map(renderCardMarkdown),
  );
  return lines.join("\n");
}

export function renderVercelCloudArchitectureMarkdown(): string {
  return renderTopologyMarkdown(vercelCloudTopology);
}

export function renderSelfHostedArchitectureMarkdown(): string {
  return renderTopologyMarkdown(selfHostedTopology);
}
