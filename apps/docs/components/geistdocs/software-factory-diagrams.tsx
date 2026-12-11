import { SiGithub, SiPostgresql } from "@icons-pack/react-simple-icons";
import {
  IconArrowDown,
  IconCheck,
  IconLinked,
  IconMessage,
  IconSandbox,
  IconShieldCheck,
  IconSparkles,
  IconWorkflow,
  IconWrench,
} from "@vercel/geistdocs/assets/icons";
import { ArrowLeftRight, ArrowRight } from "lucide-react";
import type { JSX, ReactNode } from "react";
import {
  type DiagramCard,
  type DiagramIconId,
  type SampleThreadFlow,
  type SoftwareFactoryTopology,
  selfHostedTopology,
  vercelCloudTopology,
} from "@/lib/geistdocs/software-factory-diagrams";
import { cn } from "@/lib/utils";

const ICONS: Record<DiagramIconId, ReactNode> = {
  github: <SiGithub size={14} />,
  slack: <IconMessage size={15} />,
  workflow: <IconWorkflow size={15} />,
  postgres: <SiPostgresql size={14} />,
  gateway: <IconSparkles size={15} />,
  traces: <IconWrench size={15} />,
  sandbox: <IconSandbox size={15} />,
  pr: <IconLinked size={15} />,
  review: <IconShieldCheck size={15} />,
  merge: <IconCheck size={15} />,
};

function Card({ card, className }: { card: DiagramCard; className?: string }): JSX.Element {
  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-2.5 rounded-lg border border-gray-alpha-400 bg-background-100 p-3.5",
        className,
      )}
    >
      <span aria-hidden className="mt-0.5 shrink-0 text-gray-900">
        {ICONS[card.icon]}
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium text-copy-14 text-gray-1000">{card.title}</span>
        <span className="text-copy-13 text-gray-900">{card.description}</span>
      </div>
    </div>
  );
}

function FlowStep({ label }: { label: string }): JSX.Element {
  return (
    <div className="flex flex-col items-center gap-1 py-2.5 text-center text-copy-13 text-gray-900">
      <span>{label}</span>
      <IconArrowDown aria-hidden size={15} className="text-gray-700" />
    </div>
  );
}

function BoundaryDivider({ label }: { label: string }): JSX.Element {
  return (
    <div className="relative flex items-center justify-center py-3">
      <div
        aria-hidden
        className="absolute inset-x-0 border-gray-alpha-500 border-t border-dashed"
      />
      <span className="relative rounded-md border border-gray-alpha-400 bg-background-100 px-2.5 py-0.5 text-copy-13 text-gray-900">
        {label}
      </span>
    </div>
  );
}

function ThreadFlowRow({ row }: { row: SampleThreadFlow }): JSX.Element {
  const SyncArrow = row.sync === "two-way" ? ArrowLeftRight : ArrowRight;
  return (
    <li className="grid grid-cols-1 items-center gap-1.5 rounded-lg border border-gray-alpha-400 bg-background-100/50 p-2 md:grid-cols-[minmax(0,1fr)_28px_minmax(0,0.9fr)_28px_minmax(0,1fr)] md:gap-2 md:border-0 md:bg-transparent md:p-0">
      <div className="flex min-w-0 items-start gap-2.5 rounded-lg border border-gray-alpha-400 bg-background-100 px-3 py-2.5">
        <span aria-hidden className="mt-0.5 shrink-0 text-gray-900">
          {ICONS[row.source.icon]}
        </span>
        <div className="flex min-w-0 flex-col">
          <span className="font-medium text-copy-13 text-gray-1000">{row.source.kind}</span>
          <span className="text-copy-13 text-gray-900">{row.source.title}</span>
        </div>
      </div>

      <span
        aria-label={row.sync === "two-way" ? "syncs both ways with" : "syncs one way into"}
        className="flex justify-center text-gray-700"
        title={row.sync === "two-way" ? "Two-way sync" : "One-way sync"}
      >
        <SyncArrow aria-hidden className="size-3.5 rotate-90 md:rotate-0" />
      </span>

      <div className="flex min-w-0 flex-col rounded-lg border border-gray-alpha-500 bg-background-100 px-3 py-2.5">
        <span className="font-medium text-copy-13 text-gray-1000">{row.thread.title}</span>
        <span className="text-copy-13 text-gray-900">{row.thread.state}</span>
      </div>

      <span aria-label="wakes" className="flex justify-center text-gray-700" title="Wakes session">
        <ArrowRight aria-hidden className="size-3.5 rotate-90 md:rotate-0" />
      </span>

      <div className="flex min-w-0 items-start gap-2.5 rounded-lg border border-gray-alpha-400 bg-background-100 px-3 py-2.5">
        <span aria-hidden className="mt-0.5 shrink-0 text-gray-900">
          <IconWorkflow size={15} />
        </span>
        <div className="flex min-w-0 flex-col">
          <span className="font-medium text-copy-13 text-gray-1000">{row.session.title}</span>
          <span className="text-copy-13 text-gray-900">{row.session.detail}</span>
        </div>
      </div>
    </li>
  );
}

function TopologyDiagram({ topology }: { topology: SoftwareFactoryTopology }): JSX.Element {
  return (
    <figure
      aria-label={topology.ariaLabel}
      className="not-prose my-8 w-full min-w-0 rounded-xl border border-gray-alpha-400 bg-background-200 p-4 sm:p-5"
    >
      <div className="hidden grid-cols-[minmax(0,1fr)_28px_minmax(0,0.9fr)_28px_minmax(0,1fr)] items-end gap-2 px-1 pb-2 md:grid">
        <span className="font-medium text-copy-13 text-gray-900">Sources</span>
        <span />
        <span className="font-medium text-copy-13 text-gray-1000">{topology.boardLabel}</span>
        <span />
        <span className="font-medium text-copy-13 text-gray-900">1 session per thread</span>
      </div>

      <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
        {topology.threads.map((row) => (
          <ThreadFlowRow key={row.source.kind} row={row} />
        ))}
      </ul>

      <p className="mt-3 text-copy-13 text-gray-900">{topology.threadFootnote}</p>

      <FlowStep label={topology.sessionConnector} />

      <section className="rounded-xl border border-gray-alpha-500 bg-background-100 p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="font-mono font-medium text-gray-1000 text-label-14 uppercase tracking-[0.08em]">
            {topology.runtime.title}
          </span>
          <span className="text-copy-13 text-gray-700">{topology.runtime.description}</span>
        </div>

        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          {topology.runtime.services.map((card) => (
            <Card key={card.title} card={card} className="bg-background-200" />
          ))}
        </div>

        <BoundaryDivider label={topology.runtime.boundary} />

        <Card card={topology.runtime.sandbox} className="border-dashed bg-background-200" />
      </section>

      <FlowStep label={topology.prConnector} />

      <div className="grid gap-3 sm:grid-cols-3">
        {topology.mergeSteps.map((card) => (
          <Card key={card.title} card={card} />
        ))}
      </div>
    </figure>
  );
}

export function VercelCloudArchitectureDiagram(): JSX.Element {
  return <TopologyDiagram topology={vercelCloudTopology} />;
}

export function SelfHostedArchitectureDiagram(): JSX.Element {
  return <TopologyDiagram topology={selfHostedTopology} />;
}
