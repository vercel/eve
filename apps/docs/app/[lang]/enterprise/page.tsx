import {
  IconCheck,
  IconChevronRightSmall,
  IconLinked,
  IconShieldCheck,
  IconSparkles,
  IconThumbUp,
  IconUser,
  IconWorkflow,
  IconWrench,
} from "@vercel/geistdocs/assets/icons";
import { Plus } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { canonicalAlternates, canonicalRoutes } from "@/lib/geistdocs/canonical";
import { supportedLanguages } from "@/lib/geistdocs/languages";
import { pageTitleMetadata } from "@/lib/geistdocs/metadata-title";
import { staticOgImageObject } from "@/lib/geistdocs/og";
import { enterpriseStructuredData } from "@/lib/geistdocs/structured-data";
import { FeatureCard } from "../(home)/components/control-visual";
import { HomeSection } from "../(home)/components/section";
import {
  DurableApprovalVisual,
  EnterpriseHeroArchitecture,
  PolicyAsCodeVisual,
  TrustBoundaryVisual,
} from "./components/enterprise-visuals";

const title = "Enterprise";
const description =
  "Build and operate durable enterprise AI agents with eve. Keep instructions and policies in git, isolate tool execution in sandboxes, and deploy on Vercel or your own infrastructure.";
const titleMetadata = pageTitleMetadata(title);

export const metadata: Metadata = {
  ...titleMetadata,
  description,
  alternates: canonicalAlternates(canonicalRoutes.enterprise),
  openGraph: {
    ...titleMetadata.openGraph,
    description,
    images: [staticOgImageObject],
    type: "website",
    url: canonicalRoutes.enterprise,
  },
  twitter: {
    ...titleMetadata.twitter,
    card: "summary_large_image",
    description,
    images: [staticOgImageObject],
  },
};

export const generateStaticParams = () => supportedLanguages.map((lang) => ({ lang }));

const primaryAction =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-full bg-gray-1000 px-5 font-medium text-background-100 text-label-14 transition-colors hover:bg-gray-900";
const secondaryAction =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-full border border-gray-400 bg-background-100 px-5 font-medium text-gray-1000 text-label-14 transition-colors hover:bg-gray-100";

const WHY_PILLARS: {
  title: string;
  text: string;
  href: string;
  icon: ReactNode;
  visual: ReactNode;
}[] = [
  {
    title: "Your agent lives in git",
    text: "Instructions, tools, and hooks are plain files in your repository. Review behavior changes in pull requests and run evals in CI before shipping.",
    href: "/docs/concepts/project-structure",
    icon: <IconWrench aria-hidden size={16} />,
    visual: <PolicyAsCodeVisual />,
  },
  {
    title: "Secrets stay out of the sandbox",
    text: "Credentials remain in the trusted app runtime and never enter the sandbox or model context. Shell commands run inside isolated microVMs or Docker containers.",
    href: "/docs/concepts/security-model",
    icon: <IconShieldCheck aria-hidden size={16} />,
    visual: <TrustBoundaryVisual />,
  },
  {
    title: "Runs survive restarts and waits",
    text: "eve checkpoints every step so long-running tasks survive deploys and multi-day human approvals. Mix autonomous loops with deterministic workflows in one run.",
    href: "/docs/concepts/execution-model-and-durability",
    icon: <IconWorkflow aria-hidden size={16} />,
    visual: <DurableApprovalVisual />,
  },
];

const WHAT_TO_BUILD = [
  {
    category: "Internal operations",
    title: "Workplace assistants",
    description:
      "Handle requests in Slack and Microsoft Teams, query internal services over MCP or OpenAPI, and require manager approval before write actions.",
    href: "/docs/use-cases",
    cta: "Explore use cases",
  },
  {
    category: "Engineering",
    title: "Incident and code agents",
    description:
      "Investigate GitHub issues and Linear tickets inside isolated sandboxes with credential brokering, run tests, and open pull requests.",
    href: "/docs/code-extension",
    cta: "Read the code extension docs",
  },
  {
    category: "Customer products",
    title: "Multi-tenant embedded agents",
    description:
      "Embed one deployment inside a Next.js, Nuxt, or SvelteKit app where each tenant resolves its own tools, memory, and model routing at runtime.",
    href: "/docs/guides/dynamic-capabilities",
    cta: "Read dynamic capabilities",
  },
  {
    category: "Scheduled work",
    title: "Background operations",
    description:
      "Run nightly reconciliations, compliance checks, and weekly briefs on durable schedules that combine deterministic code with model reasoning.",
    href: "/docs/schedules",
    cta: "Configure schedules",
  },
];

const HOW_IT_WORKS = [
  {
    step: "01",
    title: "Author the agent as files",
    summary:
      "Write instructions in Markdown, tools and workflows in TypeScript, and connections to internal MCP or OpenAPI endpoints. Every change moves through pull requests and version control.",
    links: [
      { label: "Getting started", href: "/docs/getting-started" },
      { label: "Connections", href: "/docs/connections" },
    ],
  },
  {
    step: "02",
    title: "Enforce identity and approvals",
    summary:
      "Connect an OIDC identity provider so every turn runs as one verified principal. Scope tools and memory per user at runtime, and pause write operations until an authorized responder approves.",
    links: [
      { label: "Auth and route protection", href: "/docs/guides/auth-and-route-protection" },
      { label: "Human in the loop", href: "/docs/human-in-the-loop" },
    ],
  },
  {
    step: "03",
    title: "Test with evals and traces",
    summary:
      "Gate releases in CI with eve eval using tool stubs, assertions, and LLM judges. Inspect production turns and token costs in Vercel Agent Runs or export OpenTelemetry traces to your collector.",
    links: [
      { label: "Evals", href: "/docs/evals" },
      { label: "OpenTelemetry", href: "/docs/observability/otel" },
    ],
  },
  {
    step: "04",
    title: "Deploy where your team runs",
    summary:
      "Ship the same agent directory to Vercel for managed workflows and microVM sandboxes, or build a standalone Node.js server backed by Postgres and Docker inside your own VPC.",
    links: [
      { label: "Deployment overview", href: "/docs/guides/deployment" },
      { label: "Self-hosting guide", href: "/docs/guides/deployment/self-hosting" },
    ],
  },
];

const GOVERNANCE_CONTROLS: {
  title: string;
  text: string;
  href: string;
  icon: ReactNode;
}[] = [
  {
    title: "Identity and route protection",
    icon: <IconShieldCheck aria-hidden size={16} />,
    text: "Bring any OIDC provider. Each turn runs as one verified principal, and built-in platform channels verify webhook signatures in constant time.",
    href: "/docs/guides/auth-and-route-protection",
  },
  {
    title: "Multi-tenant isolation",
    icon: <IconUser aria-hidden size={16} />,
    text: "Resolve instructions, tools, memory, and schedules per signed-in user or organization at runtime from a single deployment.",
    href: "/docs/patterns/multi-tenant-auth",
  },
  {
    title: "Human-in-the-loop approvals",
    icon: <IconThumbUp aria-hidden size={16} />,
    text: "Pause tool calls for hours or days until an authorized responder approves or rejects from Slack, Microsoft Teams, or your web app.",
    href: "/docs/human-in-the-loop",
  },
  {
    title: "MCP and OpenAPI connections",
    icon: <IconLinked aria-hidden size={16} />,
    text: "Connect internal services with OAuth or service tokens. eve injects credentials on outbound requests and never writes them to session state.",
    href: "/docs/connections",
  },
  {
    title: "Observability and evals",
    icon: <IconCheck aria-hidden size={16} />,
    text: "Export OpenTelemetry traces, inspect runs in Vercel Agent Runs, and verify agent behavior in CI with eve eval suites.",
    href: "/docs/observability/agent-runs",
  },
  {
    title: "Any model and channel",
    icon: <IconSparkles aria-hidden size={16} />,
    text: "Switch models in agent.ts with provider fallback across Slack, Microsoft Teams, GitHub, Linear, WhatsApp, web chat, and A2A.",
    href: "/docs/channels",
  },
];

const DEPLOYMENT_COMPARISON = [
  {
    capability: "Workflows",
    vercel: "Vercel Workflows",
    selfHosted: "Postgres, local disk, or custom world",
  },
  {
    capability: "Sandbox",
    vercel: "Vercel Sandbox",
    selfHosted: "Docker or custom provider",
  },
  {
    capability: "Model access",
    vercel: "AI Gateway",
    selfHosted: "AI Gateway or AI SDK provider",
  },
  {
    capability: "Schedules",
    vercel: "Vercel Schedules",
    selfHosted: "Built-in runner in eve start",
  },
  {
    capability: "Observability",
    vercel: "Agent Runs and OpenTelemetry",
    selfHosted: "OpenTelemetry",
  },
];

const FAQS = [
  {
    question: "Can we self-host eve or switch model providers later?",
    answer:
      "Yes. eve is Apache-2.0 open source, and the same agent directory builds for Vercel or a standalone Node.js server in your own cloud. Changing models is a one-line edit in agent.ts through Vercel AI Gateway or any AI SDK provider.",
  },
  {
    question: "Where do secrets and credentials live at runtime?",
    answer:
      "All environment secrets, OAuth tokens, and tool implementations stay in the trusted app runtime. Shell commands run inside a separate per-session sandbox without process.env, and credential brokering injects auth headers at the firewall when a sandbox command needs authenticated network access.",
  },
  {
    question: "How does eve isolate multiple teams or customers in one deployment?",
    answer:
      "Dynamic capabilities resolve instructions, tools, skills, and memory for the authenticated caller on every request. Because each turn binds to one verified principal, another person in a shared thread cannot steer or hijack an active turn.",
  },
  {
    question: "How do teams review and test behavior changes before deploying?",
    answer:
      "Instructions, hooks, and tool definitions live in git, so changes follow your normal pull request review. Run eve eval in CI with deterministic assertions and tool stubs to catch regressions before deploying.",
  },
];

export default function EnterprisePage() {
  return (
    <main className="w-full min-w-0 bg-background-200 pb-24">
      <JsonLd data={enterpriseStructuredData({ description, faqs: FAQS })} />

      <div className="mx-auto w-full max-w-[1448px] px-6">
        <section
          aria-labelledby="enterprise-title"
          className="grid items-center gap-12 pt-14 pb-16 md:pt-20 md:pb-24 lg:grid-cols-12 lg:gap-x-8 lg:pt-28 lg:pb-28"
        >
          <div className="flex min-w-0 flex-col gap-6 lg:col-span-6 lg:pr-6">
            <h1
              className="text-balance text-heading-48 text-gray-1000 sm:text-heading-56 xl:text-heading-64"
              id="enterprise-title"
            >
              Build your enterprise agent with eve
            </h1>
            <p className="max-w-[36rem] text-balance text-copy-18 text-gray-900 sm:text-copy-20">
              An open-source framework for durable backend agents. Keep policies in git, isolate
              tool execution in sandboxes, and run on Vercel or your own infrastructure.
            </p>
            <div className="mt-2 flex flex-wrap gap-3">
              <Link className={primaryAction} href="/docs/getting-started" prefetch={true}>
                Get started
              </Link>
              <Link
                className={secondaryAction}
                href="/docs/concepts/security-model"
                prefetch={true}
              >
                Read the security model
              </Link>
            </div>
          </div>

          <div className="min-w-0 lg:col-span-6">
            <EnterpriseHeroArchitecture />
          </div>
        </section>

        <HomeSection
          id="why-eve"
          lede={
            <span className="block text-balance">
              Agent pilots often stall on the way to production when secrets reach the model,
              long-running tasks fail on deploys, or every team rebuilds auth and evals by hand.
            </span>
          }
          title="Why teams build on eve"
        >
          <ul className="m-0 grid list-none gap-x-6 gap-y-16 p-0 md:grid-cols-12">
            {WHY_PILLARS.map((pillar) => (
              <FeatureCard
                className="md:col-span-6 lg:col-span-4"
                href={pillar.href}
                icon={pillar.icon}
                key={pillar.title}
                title={pillar.title}
                visual={pillar.visual}
              >
                <span className="block text-balance">{pillar.text}</span>
              </FeatureCard>
            ))}
          </ul>
        </HomeSection>

        <HomeSection
          id="what-you-can-build"
          lede={
            <span className="block text-balance">
              Use the same framework for internal assistants, customer-facing agents, and scheduled
              background operations.
            </span>
          }
          title="What you can build"
        >
          <div className="grid gap-6 md:grid-cols-2">
            {WHAT_TO_BUILD.map(
              ({ category, cta, description: itemDesc, href, title: cardTitle }) => (
                <article
                  className="flex min-w-0 flex-col justify-between gap-6 rounded-xl border border-gray-300 bg-background-100 p-6 sm:p-8"
                  key={cardTitle}
                >
                  <div className="flex flex-col gap-3">
                    <span className="font-mono text-gray-800 text-label-13">{category}</span>
                    <h3 className="text-balance text-heading-24 text-gray-1000">{cardTitle}</h3>
                    <p className="text-balance text-copy-16 text-gray-900">{itemDesc}</p>
                  </div>
                  <Link
                    className="group inline-flex w-fit items-center gap-1 font-medium text-gray-1000 text-label-14"
                    href={href}
                    prefetch={true}
                  >
                    {cta}
                    <IconChevronRightSmall
                      aria-hidden
                      className="transition-transform group-hover:translate-x-0.5"
                      size={14}
                    />
                  </Link>
                </article>
              ),
            )}
          </div>
        </HomeSection>

        <section
          aria-labelledby="how-it-works-title"
          className="grid gap-12 py-16 sm:py-24 lg:grid-cols-12 lg:gap-x-16"
          id="how-it-works"
        >
          <div className="flex flex-col gap-4 lg:sticky lg:top-28 lg:col-span-5 lg:self-start">
            <h2
              className="text-balance text-heading-32 text-gray-1000 sm:text-heading-40"
              id="how-it-works-title"
            >
              How teams adopt eve
            </h2>
            <p className="max-w-[32rem] text-balance text-copy-18 text-gray-900">
              Start with an agent directory in your repository, add identity and approval rules, and
              deploy to your preferred runtime.
            </p>
          </div>

          <ol className="m-0 list-none border-gray-400 border-t p-0 lg:col-span-7">
            {HOW_IT_WORKS.map(({ links, step, summary, title: stepTitle }) => (
              <li
                className="grid gap-x-6 gap-y-3 border-gray-400 border-b py-8 sm:grid-cols-[2.5rem_minmax(0,1fr)]"
                key={step}
              >
                <span aria-hidden="true" className="pt-1 font-mono text-copy-14 text-gray-800">
                  {step}
                </span>
                <div className="flex min-w-0 flex-col gap-3">
                  <h3 className="text-balance text-heading-24 text-gray-1000">{stepTitle}</h3>
                  <p className="text-balance text-copy-16 text-gray-900">{summary}</p>
                  <div className="flex flex-wrap gap-x-5 gap-y-2 pt-1">
                    {links.map((link) => (
                      <Link
                        className="group inline-flex items-center gap-1 font-medium text-gray-1000 text-label-14 underline decoration-gray-400 underline-offset-4 transition-colors hover:decoration-gray-1000"
                        href={link.href}
                        key={link.href}
                        prefetch={true}
                      >
                        {link.label}
                        <IconChevronRightSmall
                          aria-hidden
                          className="transition-transform group-hover:translate-x-0.5"
                          size={13}
                        />
                      </Link>
                    ))}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </section>

        <HomeSection
          id="governance"
          lede={
            <span className="block text-balance">
              Each control below is part of the eve framework and lives in your agent directory.
            </span>
          }
          title="Governance and security controls"
        >
          <ul className="m-0 grid list-none gap-x-6 gap-y-12 p-0 md:grid-cols-12 lg:gap-y-16">
            {GOVERNANCE_CONTROLS.map((control) => (
              <FeatureCard
                className="md:col-span-6 lg:col-span-4"
                href={control.href}
                icon={control.icon}
                key={control.title}
                title={control.title}
              >
                <span className="block text-balance">{control.text}</span>
              </FeatureCard>
            ))}
          </ul>
        </HomeSection>

        <HomeSection
          action={
            <Link className={secondaryAction} href="/docs/guides/deployment" prefetch={true}>
              Compare deployment guides
            </Link>
          }
          id="deployment"
          lede={
            <span className="block text-balance">
              Run managed on Vercel or self-host as a Node.js service inside your own cloud without
              changing your agent code.
            </span>
          }
          title="Run on Vercel or your own infrastructure"
        >
          <div className="overflow-x-auto rounded-xl border border-gray-300 bg-background-100">
            <table className="w-full min-w-[36rem] border-collapse text-left">
              <thead>
                <tr className="border-gray-300 border-b">
                  <th className="px-6 py-4 font-medium text-gray-900 text-label-13" scope="col">
                    Capability
                  </th>
                  <th className="px-6 py-4 font-medium text-gray-1000 text-label-14" scope="col">
                    Managed on Vercel
                  </th>
                  <th className="px-6 py-4 font-medium text-gray-1000 text-label-14" scope="col">
                    Self-hosted
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-300">
                {DEPLOYMENT_COMPARISON.map(({ capability, selfHosted, vercel }) => (
                  <tr key={capability}>
                    <th className="px-6 py-4 font-medium text-copy-14 text-gray-1000" scope="row">
                      {capability}
                    </th>
                    <td className="px-6 py-4 text-copy-14 text-gray-900">{vercel}</td>
                    <td className="px-6 py-4 text-copy-14 text-gray-900">{selfHosted}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </HomeSection>

        <HomeSection id="faq" title="Frequently asked questions">
          <div className="divide-y divide-gray-400 border-gray-400 border-y">
            {FAQS.map(({ answer, question }) => (
              <details className="group" key={question}>
                <summary className="flex min-h-16 cursor-pointer list-none items-center justify-between gap-4 py-4 text-balance text-gray-1000 text-heading-16 [&::-webkit-details-marker]:hidden">
                  <span className="min-w-0">{question}</span>
                  <Plus
                    aria-hidden
                    className="shrink-0 text-gray-900 transition-transform group-open:rotate-45"
                    size={18}
                  />
                </summary>
                <p className="max-w-[70ch] pr-8 pb-6 text-balance text-copy-16 text-gray-900">
                  {answer}
                </p>
              </details>
            ))}
          </div>
        </HomeSection>

        <section aria-labelledby="enterprise-cta-title" className="pt-12 pb-16 sm:pt-16 sm:pb-24">
          <div className="flex flex-col gap-8 rounded-2xl border border-gray-300 bg-background-100 p-8 sm:p-12 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex max-w-[40rem] flex-col gap-3">
              <h2
                className="text-balance text-heading-32 text-gray-1000 sm:text-heading-40"
                id="enterprise-cta-title"
              >
                Build your enterprise agent today
              </h2>
              <p className="text-balance text-copy-16 text-gray-900 sm:text-copy-18">
                Create your first agent directory locally, verify it with evals, and deploy it to
                the infrastructure your team already runs.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Link className={primaryAction} href="/docs/getting-started" prefetch={true}>
                Get started
              </Link>
              <Link
                className={secondaryAction}
                href="/docs/guides/deployment/self-hosting"
                prefetch={true}
              >
                Self-hosting guide
              </Link>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
