import {
  IconCheck,
  IconLinked,
  IconMessage,
  IconSandbox,
  IconShieldCheck,
  IconSparkles,
  IconThumbUp,
  IconWorkflow,
} from "@vercel/geistdocs/assets/icons";
import { Lock } from "lucide-react";
import type { JSX } from "react";
import { cn } from "@/lib/utils";
import {
  GrayBadge,
  LimitLine,
  pct,
  RuledList,
  ruledRow,
  Visual,
  view,
} from "../../(home)/components/control-visual";
import { AppWindow } from "../../(home)/components/section";

const RUNTIME_ITEMS = [
  "Secrets and OAuth tokens",
  "Per-user tools and hooks",
  "Checkpointed sessions",
];

const SANDBOX_ITEMS = ["MicroVM or Docker container", "Isolated /workspace", "Egress allowlist"];

export function EnterpriseHeroArchitecture(): JSX.Element {
  return (
    <AppWindow title="eve trust boundary">
      <div className="@container flex flex-col gap-3.5 bg-background-200 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-300 bg-background-100 px-3.5 py-2.5">
          <span className="flex items-center gap-2 font-medium text-gray-1000 text-label-13">
            <IconMessage aria-hidden className="shrink-0" size={14} />
            Verified caller
          </span>
          <span className="font-mono text-gray-800 text-label-13">OIDC · Slack · Teams · Web</span>
        </div>

        <div className="grid gap-3 @lg:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-gray-400 bg-background-100 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2 whitespace-nowrap font-medium text-gray-1000 text-label-13">
                <IconShieldCheck aria-hidden className="shrink-0" size={15} />
                App runtime
              </span>
              <span className="shrink-0 whitespace-nowrap rounded-full bg-gray-1000 px-2 py-0.5 font-medium text-[11px] text-background-100">
                Trusted
              </span>
            </div>
            <ul className="m-0 flex list-none flex-col gap-2 p-0 text-copy-13 text-gray-900">
              {RUNTIME_ITEMS.map((item) => (
                <li className="flex items-center gap-2" key={item}>
                  <IconCheck aria-hidden className="shrink-0 text-gray-1000" size={13} />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-gray-400 border-dashed bg-background-200 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2 whitespace-nowrap font-medium text-gray-1000 text-label-13">
                <IconSandbox aria-hidden className="shrink-0" size={15} />
                Sandbox
              </span>
              <span className="shrink-0 whitespace-nowrap rounded-full border border-gray-400 bg-background-100 px-2 py-0.5 font-medium text-[11px] text-gray-900">
                No secrets
              </span>
            </div>
            <ul className="m-0 flex list-none flex-col gap-2 p-0 text-copy-13 text-gray-900">
              {SANDBOX_ITEMS.map((item) => (
                <li className="flex items-center gap-2" key={item}>
                  <Lock aria-hidden className="shrink-0 text-gray-800" size={12} />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-300 bg-background-100 px-3.5 py-2.5">
          <span className="flex items-center gap-2 font-medium text-gray-1000 text-label-13">
            <IconWorkflow aria-hidden className="shrink-0" size={14} />
            Telemetry and checks
          </span>
          <span className="font-mono text-gray-800 text-label-13">
            OpenTelemetry · Agent Runs · eve eval
          </span>
        </div>
      </div>
    </AppWindow>
  );
}

type Token = [string, "name" | "muted"];

const POLICY_LINES: { n: number; added: boolean; tokens: Token[] }[] = [
  {
    n: 1,
    added: false,
    tokens: [
      ["import", "muted"],
      [" { ", "muted"],
      ["defineHook", "name"],
      [" } ", "muted"],
      ["from", "muted"],
      [' "eve/hooks"', "muted"],
      [";", "muted"],
    ],
  },
  { n: 2, added: false, tokens: [] },
  {
    n: 3,
    added: false,
    tokens: [
      ["export default", "muted"],
      [" defineHook", "name"],
      ["({", "muted"],
    ],
  },
  {
    n: 4,
    added: false,
    tokens: [
      ["  events", "name"],
      [": {", "muted"],
    ],
  },
  {
    n: 5,
    added: true,
    tokens: [
      ['    "call.settled"', "name"],
      ["(event, ctx) {", "muted"],
    ],
  },
  {
    n: 6,
    added: false,
    tokens: [
      ["      audit", "name"],
      ["(ctx.session.id, event);", "muted"],
    ],
  },
];

export function PolicyAsCodeVisual(): JSX.Element {
  return (
    <Visual caption="Editor showing agent/hooks/audit.ts in git subscribing to call.settled events with defineHook from eve/hooks.">
      <div
        aria-hidden
        className="absolute inset-0 select-none font-mono text-[3.12cqw] [mask-composite:intersect] [mask-image:linear-gradient(to_bottom,black_88%,transparent),linear-gradient(to_right,black_82%,transparent)]"
      >
        <div className="absolute top-[17%] -right-[1em] left-[9.5625%] min-h-full overflow-hidden rounded-t-[0.85em] border border-gray-alpha-400 bg-background-100">
          <span className="absolute inset-y-0 left-[2.75em] border-gray-alpha-400 border-l" />
          <ol className="relative m-0 list-none p-0 pt-[1.25em] leading-[1.8]">
            {POLICY_LINES.map(({ added, n, tokens }) => (
              <li
                className={cn(
                  "flex whitespace-pre",
                  added &&
                    "-my-[1.5px] bg-linear-to-r from-gray-alpha-200 from-30% to-transparent to-90% py-[1.5px] shadow-[inset_2px_0_0_var(--ds-gray-1000)]",
                )}
                key={n}
              >
                <span
                  className={cn(
                    "w-[2.75em] shrink-0 pr-[0.75em] text-right tabular-nums",
                    added ? "text-gray-1000" : "text-gray-600",
                  )}
                >
                  {n}
                </span>
                <code className="flex-1 pl-[0.75em] font-mono">
                  {tokens.map(([text, tone], idx) => (
                    <span
                      className={tone === "name" ? "text-gray-1000" : "text-gray-900"}
                      key={idx}
                    >
                      {text}
                    </span>
                  ))}
                  {added ? (
                    <span className="relative ml-px inline-block">
                      <span className="absolute -top-[1.05em] left-0 h-[1.35em] w-[1.5px] bg-gray-1000" />
                    </span>
                  ) : null}
                </code>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </Visual>
  );
}

const BOUNDARY_ROWS = [
  {
    name: "process.env",
    badge: "Runtime",
    icon: <IconShieldCheck className="size-[0.95em] shrink-0 text-gray-1000" />,
  },
  {
    name: "OAuth tokens",
    badge: "Runtime",
    icon: <IconLinked className="size-[0.95em] shrink-0 text-gray-1000" />,
  },
  {
    name: "bash",
    badge: "Sandbox",
    icon: <IconSandbox className="size-[0.95em] shrink-0 text-gray-900" />,
  },
];

export function TrustBoundaryVisual(): JSX.Element {
  return (
    <Visual caption="Trust boundary list showing process.env and OAuth tokens in the runtime, and bash commands isolated in the sandbox.">
      <RuledList
        header={
          <>
            <IconShieldCheck className="size-[1em]" />
            Isolated at runtime
          </>
        }
      >
        {BOUNDARY_ROWS.map(({ badge, icon, name }) => (
          <li className={cn(ruledRow, "gap-[0.75em]")} key={name}>
            {icon}
            <span className="w-[7.25em] shrink-0 whitespace-nowrap font-mono text-[0.7em] text-gray-1000 leading-none">
              {name}
            </span>
            <GrayBadge>{badge}</GrayBadge>
          </li>
        ))}
      </RuledList>
    </Visual>
  );
}

const CHECKPOINT_NODES = [
  { x: 52, shape: "round", icon: <IconSparkles /> },
  { x: 108, shape: "square", icon: <IconWorkflow /> },
  { x: 212, shape: "round", icon: <IconThumbUp /> },
  { x: 268, shape: "square", icon: <IconCheck /> },
] as const;

const chip =
  "absolute flex size-[6.5cqw] -translate-1/2 items-center justify-center bg-background-100 text-gray-1000 shadow-(--ds-shadow-border-small) [&>svg]:size-[48%]";

export function DurableApprovalVisual(): JSX.Element {
  return (
    <Visual
      caption="A checkpointed run track crossing a dashed approval boundary and resuming cleanly."
      scene={
        <>
          <defs>
            <linearGradient
              gradientUnits="userSpaceOnUse"
              id="durable-track"
              x1="20"
              x2="300"
              y1="84"
              y2="84"
            >
              <stop stopColor="var(--ds-gray-alpha-500)" stopOpacity="0" />
              <stop offset="0.14" stopColor="var(--ds-gray-alpha-500)" />
              <stop offset="0.86" stopColor="var(--ds-gray-alpha-500)" />
              <stop offset="1" stopColor="var(--ds-gray-alpha-500)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d="M20 84H300" stroke="url(#durable-track)" />
          <LimitLine id="durable-pause-limit" x={160} y1={28} y2={122} />
        </>
      }
    >
      {CHECKPOINT_NODES.map(({ icon, shape, x }) => (
        <span
          aria-hidden
          className={cn(chip, shape === "round" ? "rounded-full" : "rounded-[1.2cqw]")}
          key={x}
          style={{ left: pct(x, view.width), top: pct(84, view.height) }}
        >
          {icon}
        </span>
      ))}
      <span
        aria-hidden
        className="absolute -translate-x-1/2 -translate-y-1/2 text-[4.2cqw]"
        style={{ left: pct(160, view.width), top: pct(144, view.height) }}
      >
        <GrayBadge>Checkpoint · 18h</GrayBadge>
      </span>
    </Visual>
  );
}
