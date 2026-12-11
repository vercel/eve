import { SiGithub, SiPostgresql } from "@icons-pack/react-simple-icons";
import {
  IconAgents,
  IconArrowDown,
  IconCheck,
  IconLinked,
  IconMessage,
  IconRoute,
  IconSandbox,
  IconShieldCheck,
  IconSparkles,
  IconUser,
  IconWorkflow,
  IconWrench,
} from "@vercel/geistdocs/assets/icons";
import type { JSX, ReactNode } from "react";
import {
  type DiagramCard,
  type DiagramIconId,
  type SoftwareFactoryTopology,
  selfHostedTopology,
  vercelCloudTopology,
} from "@/lib/geistdocs/software-factory-diagrams";
import { cn } from "@/lib/utils";

const ICONS: Record<DiagramIconId, ReactNode> = {
  github: <SiGithub size={15} />,
  slack: <IconMessage size={16} />,
  board: <IconRoute size={16} />,
  workflow: <IconWorkflow size={16} />,
  postgres: <SiPostgresql size={15} />,
  gateway: <IconSparkles size={16} />,
  traces: <IconWrench size={16} />,
  sandbox: <IconSandbox size={16} />,
  pr: <IconLinked size={16} />,
  review: <IconShieldCheck size={16} />,
  merge: <IconCheck size={16} />,
  users: <IconUser size={16} />,
  cli: <IconAgents size={16} />,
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
        {card.code ? (
          <code className="mt-1 bg-transparent! p-0! font-mono text-copy-13! text-gray-700!">
            {card.code}
          </code>
        ) : null}
      </div>
    </div>
  );
}

function FlowStep({ label }: { label: string }): JSX.Element {
  return (
    <div className="flex flex-col items-center gap-1 py-2 text-center text-copy-13 text-gray-900">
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

function TopologyDiagram({ topology }: { topology: SoftwareFactoryTopology }): JSX.Element {
  return (
    <figure
      aria-label={topology.ariaLabel}
      className="not-prose my-8 w-full min-w-0 rounded-xl border border-gray-alpha-400 bg-background-200 p-4 sm:p-5"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {topology.intake.map((card) => (
          <Card key={card.title} card={card} />
        ))}
      </div>

      <FlowStep label={topology.intakeConnector} />

      <section className="rounded-xl border border-gray-alpha-500 bg-background-100 p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="font-medium text-copy-14 text-gray-1000">{topology.board.title}</span>
          <span className="text-copy-13 text-gray-700">{topology.board.subtitle}</span>
        </div>
        <p className="mt-1 text-copy-13 text-gray-900">{topology.board.description}</p>
        <div className="mt-3 grid gap-2.5 border-gray-alpha-400 border-t border-dashed pt-3 sm:grid-cols-2">
          {topology.board.collaborators.map((card) => (
            <Card key={card.title} card={card} className="bg-background-200" />
          ))}
        </div>
      </section>

      <FlowStep label={topology.wakeConnector} />

      <section className="rounded-xl border border-gray-alpha-500 bg-background-100 p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="font-mono font-medium text-gray-1000 text-label-14 uppercase tracking-[0.08em]">
            {topology.runtime.title}
          </span>
          <span className="text-copy-13 text-gray-700">{topology.runtime.description}</span>
        </div>

        <div
          className={cn(
            "mt-3 grid gap-3",
            topology.runtime.backing ? "sm:grid-cols-2" : "grid-cols-1",
          )}
        >
          <Card card={topology.runtime.primary} className="bg-background-200" />
          {topology.runtime.backing ? (
            <Card card={topology.runtime.backing} className="bg-background-200" />
          ) : null}
        </div>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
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
