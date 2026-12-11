export type DiagramIconId =
  | "github"
  | "slack"
  | "workflow"
  | "postgres"
  | "gateway"
  | "traces"
  | "sandbox"
  | "pr"
  | "review"
  | "merge";

export interface DiagramCard {
  readonly icon: DiagramIconId;
  readonly title: string;
  readonly description: string;
}

export interface SampleThreadFlow {
  readonly source: {
    readonly icon: "github" | "slack";
    readonly kind: string;
    readonly title: string;
  };
  readonly sync: "one-way" | "two-way";
  readonly thread: {
    readonly title: string;
    readonly state: string;
  };
  readonly session: {
    readonly title: string;
    readonly detail: string;
  };
}

export interface SoftwareFactoryTopology {
  readonly ariaLabel: string;
  readonly heading: string;
  readonly boardLabel: string;
  readonly boardSubtitle: string;
  readonly threads: readonly SampleThreadFlow[];
  readonly threadFootnote: string;
  readonly sessionConnector: string;
  readonly runtime: {
    readonly title: string;
    readonly description: string;
    readonly services: readonly DiagramCard[];
    readonly boundary: string;
    readonly sandbox: DiagramCard;
  };
  readonly prConnector: string;
  readonly mergeSteps: readonly DiagramCard[];
}

const SAMPLE_THREADS: readonly SampleThreadFlow[] = [
  {
    source: {
      icon: "github",
      kind: "GitHub Issue #412",
      title: "Login redirects to 404",
    },
    sync: "one-way",
    thread: {
      title: "Board thread",
      state: "Reproducing bug",
    },
    session: {
      title: "eve session",
      detail: "Reproduces & opens PR",
    },
  },
  {
    source: {
      icon: "slack",
      kind: "Slack thread",
      title: "Add retry backoff?",
    },
    sync: "two-way",
    thread: {
      title: "Board thread",
      state: "Proposal posted",
    },
    session: {
      title: "eve session",
      detail: "Proposes plan, waits",
    },
  },
  {
    source: {
      icon: "github",
      kind: "GitHub PR #408",
      title: "Fix session cache",
    },
    sync: "one-way",
    thread: {
      title: "Board thread",
      state: "Reviewing diff",
    },
    session: {
      title: "eve session",
      detail: "Runs tests & reviews",
    },
  },
];

export const vercelCloudTopology: SoftwareFactoryTopology = {
  ariaLabel: "Software factory architecture on Vercel Cloud",
  heading: "Vercel Cloud software factory topology",
  boardLabel: "Vercel Board",
  boardSubtitle: "Per-repo channels, check-ins, and tasks",
  threads: SAMPLE_THREADS,
  threadFootnote:
    "Fork PRs and the factory's own PRs do not start new threads. Teammates (Board Inspector) and external coding agents share these same threads.",
  sessionConnector: "each session runs with",
  runtime: {
    title: "Next.js app + eve",
    description: "Fluid Compute and Vercel Workflow",
    services: [
      {
        icon: "workflow",
        title: "Vercel Workflow",
        description: "Durable per-thread turns and scheduled check-ins.",
      },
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
  boardLabel: "Board (BYO Backend)",
  boardSubtitle: "PostgreSQL, blob storage, and timer runner",
  threads: SAMPLE_THREADS,
  threadFootnote:
    "Fork PRs and the factory's own PRs do not start new threads. Teammates (Board Inspector behind your SSO) and external coding agents share these same threads.",
  sessionConnector: "each session runs with",
  runtime: {
    title: "Your compute + Postgres",
    description: "Containers, Kubernetes, or Node VMs",
    services: [
      {
        icon: "postgres",
        title: "Postgres World",
        description: "Workflow runs, steps, and Graphile Worker on PostgreSQL.",
      },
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
  return [
    `### ${topology.heading}`,
    "",
    `- **${topology.boardLabel}** (${topology.boardSubtitle}): ${topology.threadFootnote}`,
    ...topology.threads.map((row) => {
      const arrow = row.sync === "two-way" ? "↔" : "→";
      return `- **${row.source.kind}** ("${row.source.title}") ${arrow} **${row.thread.title}** (${row.thread.state}) → **${row.session.title}** (${row.session.detail})`;
    }),
    ...topology.runtime.services.map(renderCardMarkdown),
    renderCardMarkdown(topology.runtime.sandbox),
    ...topology.mergeSteps.map(renderCardMarkdown),
  ].join("\n");
}

export function renderVercelCloudArchitectureMarkdown(): string {
  return renderTopologyMarkdown(vercelCloudTopology);
}

export function renderSelfHostedArchitectureMarkdown(): string {
  return renderTopologyMarkdown(selfHostedTopology);
}
