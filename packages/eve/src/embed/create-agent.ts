import type { ApprovalPolicy } from "#approval/definition.js";
import { loadDirectoryOrMountedExtensionSpec } from "#compiler/build-manifest.js";
import type { SandboxEnvironment, SandboxSelector } from "#context/sandbox-environment.js";
import type {
  AgentBuildDefinition,
  AgentCompactionDefinition,
  AgentExperimentalDefinition,
  AgentLimitsDefinition,
  AgentModelDefinition,
  AgentReasoningDefinition,
  AgentWorkflowDefinition,
  DynamicSubagentResult,
} from "#definitions/authoring/agent.js";
import type {
  ExtensionHandle,
  MountedExtension,
  NoConfigExtensionHandle,
} from "#definitions/authoring/extension.js";
import type {
  DynamicInstructionsResult,
  InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import type { RemoteAgentDefinition } from "#definitions/authoring/remote-agent.js";
import type { DynamicSkillResult, SkillDefinition } from "#definitions/authoring/skill.js";
import { isDynamicSentinel, type DynamicSentinel } from "#dynamic/definition.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type {
  InlineExtensionEntry,
  InlineSandboxDefinition,
  InlineSubagentEntry,
  RuntimeAgentDefinition,
} from "#hosts/runtime/blueprint.js";
import { sessionAgentFromConfig } from "#hosts/runtime/lower-agent-config.js";
import type { AgentToolExposure } from "#shared/agent-definition.js";
import { readExtensionSourceRoot } from "#shared/extension-source.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import { webFetch } from "#tools/provided/web-fetch.js";
import defaultWebSearch from "#tools/provided/web-search.js";
import type { WorkflowToolDefinition } from "#tools/workflow-definition.js";

export type CreateAgentInstructionEntry =
  | string
  | InstructionsDefinition
  | DynamicSentinel<DynamicInstructionsResult>;

type InstructionsSpec =
  | CreateAgentInstructionEntry
  | readonly CreateAgentInstructionEntry[]
  | Readonly<Record<string, CreateAgentInstructionEntry>>;

export type CreateAgentSkillEntry =
  | SkillDefinition
  | {
      readonly content: string;
      readonly description: string;
      readonly metadata?: Readonly<Record<string, string>>;
    }
  | DynamicSentinel<DynamicSkillResult>;

export type CreateAgentToolEntry =
  | { readonly description: string }
  | WorkflowToolDefinition
  | DynamicSentinel<unknown>
  | unknown;

export type CreateAgentSandboxInput =
  | SandboxEnvironment
  | SandboxSelector
  | { readonly default: SandboxSelector; readonly environment?: SandboxEnvironment }
  | ((...args: never[]) => unknown);

export interface CreateAgentExtensionSpec {
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly connections?: Readonly<Record<string, unknown>>;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly instructions?: InstructionsSpec;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly skills?: Readonly<Record<string, CreateAgentSkillEntry>>;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry>>;
  readonly tools?: Readonly<Record<string, CreateAgentToolEntry>>;
}

export type CreateAgentExtensionEntry =
  | MountedExtension
  | ExtensionHandle
  | NoConfigExtensionHandle
  | CreateAgentExtensionSpec;

interface NodeFields extends CreateAgentExtensionSpec {
  readonly approval?: ApprovalPolicy;
  readonly build?: AgentBuildDefinition;
  readonly compaction?: AgentCompactionDefinition;
  readonly defaultTools?: boolean;
  readonly description?: string;
  readonly experimental?: AgentExperimentalDefinition;
  readonly extensions?: Readonly<Record<string, CreateAgentExtensionEntry>>;
  readonly limits?: AgentLimitsDefinition;
  readonly memory?: unknown;
  readonly model: AgentModelDefinition;
  readonly modelContextWindowTokens?: number;
  readonly name?: string;
  readonly reasoning?: AgentReasoningDefinition;
  readonly sandbox?: CreateAgentSandboxInput;
  readonly tool?: AgentToolExposure;
  readonly workflow?: AgentWorkflowDefinition;
}

export interface CreateSubagentInput extends Omit<NodeFields, "description"> {
  readonly description: string;
}

export type CreateSubagentEntry =
  | CreateSubagentInput
  | RemoteAgentDefinition
  | DynamicSentinel<DynamicSubagentResult>;

export interface CreateAgentInput extends NodeFields {
  readonly appRoot?: string;
}

const MOUNTED_EXTENSION = Symbol.for("eve.mounted-extension");

const normalizeSandbox = (
  sandbox: CreateAgentSandboxInput | undefined,
): InlineSandboxDefinition | undefined =>
  typeof sandbox === "object" && sandbox !== null && "default" in sandbox
    ? sandbox.environment !== undefined
      ? { environment: sandbox.environment, select: sandbox.default }
      : sandbox.default
    : (sandbox as InlineSandboxDefinition | undefined);

async function toConfigSubagents(
  subagents: Readonly<Record<string, CreateSubagentEntry>> | undefined,
  appRoot: string,
): Promise<Record<string, InlineSubagentEntry> | undefined> {
  if (subagents === undefined) return undefined;
  const out: Record<string, InlineSubagentEntry> = {};
  for (const [name, entry] of Object.entries(subagents)) {
    out[name] =
      isRemoteAgentDefinition(entry) || isDynamicSentinel(entry)
        ? entry
        : await toRuntimeConfig(entry, appRoot);
  }
  return out;
}

async function toConfigExtensions(
  extensions: Readonly<Record<string, CreateAgentExtensionEntry>> | undefined,
  appRoot: string,
  parentModel: RuntimeAgentDefinition["model"] | undefined,
): Promise<Record<string, InlineExtensionEntry> | undefined> {
  if (extensions === undefined) return undefined;
  const out: Record<string, InlineExtensionEntry> = {};
  for (const [ns, entry] of Object.entries(extensions)) {
    const isMarked = (v: unknown) =>
      typeof v === "object" && v !== null && Reflect.get(v, MOUNTED_EXTENSION) === true;
    const explicitDir =
      typeof entry === "object" &&
      entry !== null &&
      typeof Reflect.get(entry, "root") === "string" &&
      !isMarked(entry)
        ? (entry as { readonly mount?: unknown; readonly root: string })
        : undefined;
    const target: unknown = explicitDir !== undefined ? explicitDir.mount : entry;
    const stampedRoot = readExtensionSourceRoot(target);
    const sourceRoot = explicitDir?.root ?? stampedRoot;
    if (sourceRoot !== undefined) {
      out[ns] = await loadDirectoryOrMountedExtensionSpec({
        appRoot,
        namespace: ns,
        parentModel,
        sourceRoot,
        stampedRoot,
        target,
      });
    } else if (
      isMarked(target) ||
      (typeof target === "function" && "config" in target && "schema" in target)
    ) {
      throw new Error(
        `Extension "${ns}" was mounted without a discoverable extension directory. ` +
          "Import a built extension package (stamped by `eve extension build`), pass `{ root, mount }` for an unbuilt local extension directory, or pass an inline extension object.",
      );
    } else if (typeof entry === "object" && entry !== null) {
      const spec = entry as CreateAgentExtensionSpec;
      const subagents = await toConfigSubagents(spec.subagents, appRoot);
      out[ns] = {
        ...(spec as InlineExtensionEntry),
        ...(subagents !== undefined && { subagents }),
      };
    }
  }
  return out;
}

async function toRuntimeConfig(
  input: Omit<CreateAgentInput, "appRoot">,
  appRoot: string,
): Promise<RuntimeAgentDefinition> {
  const { compaction, experimental, extensions, sandbox, subagents, tools, workflow, ...rest } =
    input;
  const effectiveWorkflow = workflow ?? experimental?.workflow;
  const effectiveTools =
    rest.defaultTools === false
      ? tools
      : { web_fetch: webFetch, web_search: defaultWebSearch, ...tools };
  return {
    ...rest,
    ...(effectiveTools !== undefined && { tools: effectiveTools }),
    ...(compaction !== undefined && {
      compaction: {
        ...(compaction.model !== undefined && { model: compaction.model }),
        ...(compaction.modelContextWindowTokens !== undefined && {
          modelContextWindowTokens: compaction.modelContextWindowTokens,
        }),
        ...(compaction.threshold !== undefined && { threshold: compaction.threshold }),
      },
    }),
    ...((experimental !== undefined || effectiveWorkflow !== undefined) && {
      experimental: {
        ...experimental,
        ...(effectiveWorkflow !== undefined && { workflow: effectiveWorkflow }),
      },
    }),
    ...(extensions !== undefined && {
      extensions: await toConfigExtensions(extensions, appRoot, input.model as never),
    }),
    ...(sandbox !== undefined && { sandbox: normalizeSandbox(sandbox) }),
    ...(subagents !== undefined && { subagents: await toConfigSubagents(subagents, appRoot) }),
  } as RuntimeAgentDefinition;
}

export async function createAgent(input: CreateAgentInput): Promise<SessionAgent> {
  const { appRoot, ...rest } = input;
  return sessionAgentFromConfig(await toRuntimeConfig(rest, appRoot ?? process.cwd()), {
    appRoot,
    name: input.name,
  });
}
