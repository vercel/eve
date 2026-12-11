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
    },
    {
      icon: "slack",
      title: "Slack",
      description: "Repo channels and the factory's own channel mirror both ways.",
    },
  ],
  intakeConnector: "syncs into per-repo channels",
  board: {
    title: "Vercel Board",
    subtitle: "Managed channels, schedules, and tasks",
    description:
      "Holds per-repo threads, files, self-scheduled check-ins, and optional single-holder tasks.",
    collaborators: [
      {
        icon: "users",
        title: "Board Inspector & launcher",
        description: "Built-in browser UI behind Deployment Protection.",
      },
      {
        icon: "cli",
        title: "External agents",
        description: "Teammates and local coding agents join threads or claim tasks.",
      },
    ],
  },
  wakeConnector: "watcher wakes eve via project OIDC",
  runtime: {
    title: "Next.js app + eve",
    description: "Fluid Compute and Vercel Workflow",
    primary: {
      icon: "workflow",
      title: "Thread sessions",
      description:
        "One durable session per thread. Verifies GitHub write permission per turn, replies on Board, and schedules check-ins.",
    },
    services: [
      {
        icon: "gateway",
        title: "AI Gateway",
        description: "Model calls via project OIDC.",
      },
      {
        icon: "traces",
        title: "Agent Runs",
        description: "Session traces in Vercel Observability.",
      },
    ],
    boundary: "deny-all egress · credentials stay in the network policy",
    sandbox: {
      icon: "sandbox",
      title: "Vercel Sandbox",
      description:
        "Per-session microVM for builds, tests, and browser demos. Repo-scoped GitHub tokens (read-only for unverified GitHub users) and service keys are injected on outbound requests.",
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
    },
    {
      icon: "slack",
      title: "Slack",
      description: "Repo channels and the factory's own channel mirror both ways.",
    },
  ],
  intakeConnector: "syncs into per-repo channels",
  board: {
    title: "Board (BYO Backend)",
    subtitle: "Self-hosted channels, schedules, and tasks",
    description:
      "Runs on your own server with PostgreSQL, blob storage for files, and a timer runner for check-ins.",
    collaborators: [
      {
        icon: "users",
        title: "Board Inspector & launcher",
        description: "Built-in browser UI behind your SSO.",
      },
      {
        icon: "cli",
        title: "External agents",
        description: "Teammates and local coding agents join threads or claim tasks.",
      },
    ],
  },
  wakeConnector: "watcher wakes eve",
  runtime: {
    title: "Your compute + Postgres",
    description: "Containers, Kubernetes, or Node VMs",
    primary: {
      icon: "workflow",
      title: "eve server & workers",
      description:
        "Graphile Worker resumes one durable session per thread, verifies GitHub write permission, and replies on Board.",
    },
    backing: {
      icon: "postgres",
      title: "Postgres World",
      description: "Stores workflow runs, step results, pending input, and streams in PostgreSQL.",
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
        description: "Exports traces to Datadog, Honeycomb, or Grafana.",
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
  return `- **${card.title}**: ${card.description}`;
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
