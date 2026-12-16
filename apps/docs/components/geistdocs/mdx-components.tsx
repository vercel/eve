import { Mermaid } from "@vercel/geistdocs/components/mermaid";
import { createMdxComponents } from "@vercel/geistdocs/mdx";
import { File, Files, Folder } from "fumadocs-ui/components/files";
import { Step, Steps } from "fumadocs-ui/components/steps";
import { Flag } from "lucide-react";
import type { MDXComponents } from "mdx/types";
import Link from "next/link";
import { AgentRuntimeDiagram } from "./agent-runtime-diagram";
import { AmbientListeningFlow } from "./ambient-listening-flow";
import { CodeModeHarnessMatrix } from "./code-mode-harness-matrix";
import { CodeModeLifecycleExplorer } from "./code-mode-lifecycle-explorer";
import { CodeModeLoopCompare } from "./code-mode-loop-compare";
import { EveBenchmark } from "./eve-benchmark";
import {
  SelfHostedArchitectureDiagram,
  VercelCloudArchitectureDiagram,
} from "./software-factory-diagrams";
import { TabsWithChildren } from "./synced-tabs";
import {
  Capabilities,
  Capability,
  TemplateCard,
  TemplateCards,
  UseCaseSummaries,
  UseCaseSummary,
} from "./use-cases";

const localComponents: MDXComponents = {
  a: ({ href, ...props }) =>
    typeof href === "string" && href.startsWith("/") ? (
      <Link
        className="font-normal text-primary no-underline"
        href={href}
        {...props}
        prefetch={true}
      />
    ) : (
      <a href={href} {...props} className="font-normal text-primary no-underline" />
    ),
  File,
  Files,
  Flag,
  Folder,
  Mermaid,
  AgentRuntimeDiagram,
  AmbientListeningFlow,
  SelfHostedArchitectureDiagram,
  VercelCloudArchitectureDiagram,
  Capabilities,
  Capability,
  CodeModeHarnessMatrix,
  CodeModeLifecycleExplorer,
  CodeModeLoopCompare,
  EveBenchmark,
  Step,
  Steps,
  TabsWithChildren,
  TemplateCard,
  TemplateCards,
  UseCaseSummaries,
  UseCaseSummary,
};

export const getMDXComponents = (components?: MDXComponents): MDXComponents =>
  createMdxComponents({
    ...localComponents,
    // User components last to allow overwriting defaults.
    ...components,
  });
