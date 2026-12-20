import type { AlsContext } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import type { Announcement } from "#harness/announcements.js";
import type { InstructionsDefinition } from "#definitions/authoring/instructions.js";
import { agentInstructionsOf, renderInstructionsBlock } from "./compose-prompt.js";
import { compiledBundleOf, type CompiledBundle } from "#runtime/sessions/session-agent-key.js";
import type { ResolvedDynamicDefinition } from "#runtime/types.js";
import { createWorkspacePromptSection } from "#runtime/workspace/spec.js";
import { WORKSPACE_ROOT } from "#sandbox/workspace-types.js";
import { normalizeInstructionsDefinition } from "#internal/authored-guards.js";
import { isBrandedInstructionsEntry } from "#shared/instructions-definition.js";
import {
  authoredEvaluate,
  cachedSlot,
  digestOf,
  dynamicSlotLayer,
  mergeAnnouncements,
} from "#definitions/cached-slot.js";
import {
  section,
  SECTION_ORDER,
  type HarnessLayer,
  type HarnessStack,
  type InternalLayerRun,
} from "#definitions/harness/stack.js";
import { owningSandboxProviderOf } from "./skills.js";

type Instruction = { readonly role: "system" | "user"; readonly content: string };
type StaticUserInstruction = { readonly key: string; readonly content: string };

const layerUserInstructions = new WeakMap<HarnessLayer, readonly StaticUserInstruction[]>();

const SANDBOX_TOOL_NAMES = new Set([
  "bash",
  "read_file",
  "write_file",
  "edit_file",
  "glob",
  "grep",
]);

const STATIC_WORKSPACE_ROOT_PROVIDERS = new Set(["default", "docker", "just-bash", "vercel"]);

function extractStaticUserInstructions(
  entries: CompiledBundle["resolvedAgent"]["instructions"] | undefined,
): readonly StaticUserInstruction[] {
  return (entries ?? []).flatMap((entry) => {
    const content = entry.content.trim();
    return entry.role === "user" && content.length > 0
      ? [{ content, key: `eve.instructions:${entry.name}` }]
      : [];
  });
}

export function instructionsLayerFor(
  instructions?: CompiledBundle["resolvedAgent"]["instructions"],
): HarnessLayer {
  const closedUserInstructions =
    instructions === undefined ? undefined : extractStaticUserInstructions(instructions);
  const closedSystemBlock =
    instructions === undefined ? undefined : agentInstructionsOf(instructions);
  const layer: HarnessLayer = {
    id: "eve.instructions",
    label: "the agent's instructions",
    resolveAnnouncements: async (run, below) =>
      mergeAnnouncements(
        await below(),
        Object.fromEntries(
          (closedUserInstructions ?? staticUserInstructions(run.container)).map(
            ({ content, key }) => [key, userInstruction(content, digestOf(content))],
          ),
        ),
      ),
    resolveSystem: async (run, below) => {
      const lower = await below();
      const block =
        instructions !== undefined
          ? closedSystemBlock
          : agentInstructionsOf(compiledBundleOf(run.container)?.resolvedAgent.instructions);
      return [
        ...lower,
        section("eve.instructions", block === undefined ? "" : renderInstructionsBlock(block), {
          order: SECTION_ORDER.instructions,
          staticPrefix: true,
        }),
      ];
    },
  };
  if (closedUserInstructions !== undefined) {
    layerUserInstructions.set(layer, closedUserInstructions);
  }
  return layer;
}

export const instructionsLayer: HarnessLayer = instructionsLayerFor();

const WORKSPACE_SPEC = { id: "eve.workspace", label: "the agent's workspace" };

export interface WorkspaceLayerOptions {
  readonly sandboxProvider?: string;
  readonly workspaceSpec?: CompiledBundle["turnAgent"]["workspaceSpec"];
}

export function workspaceLayerFor(options?: WorkspaceLayerOptions): HarnessLayer {
  return {
    ...WORKSPACE_SPEC,
    resolveSystem: async (run, below) => {
      const existing = await below();
      const spec =
        options !== undefined
          ? options.workspaceSpec
          : compiledBundleOf(run.container)?.turnAgent?.workspaceSpec;
      const workspaceText = spec === undefined ? undefined : createWorkspacePromptSection(spec);
      const tools = run.tools;
      const hasSandboxTool = [...tools.entries.keys()].some((name) => SANDBOX_TOOL_NAMES.has(name));
      const cwd = hasSandboxTool
        ? await resolveWorkingDirectory(
            run,
            options !== undefined
              ? options.sandboxProvider
              : owningSandboxProviderOf(run.container),
          )
        : undefined;
      const parts = [
        ...(cwd === undefined ? [] : [`Current working directory: ${cwd}`]),
        ...(workspaceText === undefined ? [] : [workspaceText]),
      ];
      return parts.length === 0
        ? existing
        : [
            ...existing,
            section("eve.workspace", parts.join("\n\n"), {
              order: SECTION_ORDER.workspace,
              staticPrefix: true,
            }),
          ];
    },
  };
}

export const workspaceLayer: HarnessLayer = workspaceLayerFor();

async function resolveWorkingDirectory(
  run: InternalLayerRun,
  provider: string | undefined,
): Promise<string | undefined> {
  if (provider === undefined) return undefined;
  if (STATIC_WORKSPACE_ROOT_PROVIDERS.has(provider)) return WORKSPACE_ROOT;
  if (provider !== "host") return undefined;
  const kept = await cachedSlot(run, WORKSPACE_SPEC, async (_evaluation, previous) => {
    if (typeof previous === "string") return { value: previous };
    try {
      const sandbox = await run.container.get(SandboxKey)?.get();
      return sandbox == null ? null : { value: sandbox.resolvePath(".") };
    } catch {
      return null;
    }
  });
  return typeof kept?.value === "string" ? kept.value : undefined;
}

export function dynamicInstructionsLayer(
  resolver: ResolvedDynamicDefinition<"instructions">,
): HarnessLayer {
  const id = `instructions:${resolver.slug}`;
  const evaluate = authoredEvaluate(resolver.evaluate);
  return dynamicSlotLayer(
    { id, label: resolver.logicalPath },
    async (evaluation) => ({ value: instructionOf(resolver, await evaluate(evaluation)) }),
    {
      announcements: (lower, kept) => {
        const value = kept?.value;
        if (value === undefined) return lower;
        const instruction = value as Instruction | null;
        return mergeAnnouncements(lower, {
          [id]: userInstruction(
            instruction?.role === "user" ? instruction.content : undefined,
            digestOf(value),
          ),
        });
      },
      system: (lower, kept) => {
        const instruction = kept?.value as Instruction | null | undefined;
        return instruction?.role === "system" && instruction.content !== ""
          ? [
              ...lower,
              section(id, instruction.content, {
                order: SECTION_ORDER.dynamicInstructions,
                part: "own",
              }),
            ]
          : lower;
      },
    },
  );
}

function instructionOf(
  resolver: ResolvedDynamicDefinition<"instructions">,
  result: unknown,
): Instruction | null {
  if (result === null || result === undefined) return null;
  if (!isBrandedInstructionsEntry(result)) {
    throw new Error(
      `The dynamic instructions "${resolver.slug}" returned an unbranded value — wrap with defineInstructions().`,
    );
  }
  const normalized = normalizeInstructionsDefinition(
    result as InstructionsDefinition,
    "Expected dynamic instructions to match the public eve shape.",
  );
  const content = normalized.content.trim();
  return content.length === 0 ? null : { content, role: normalized.role ?? "system" };
}

function userInstruction(content: string | undefined, digest: string): Announcement {
  return {
    initial: "",
    kind: "context.instruction",
    render: () => content,
    value: content === undefined ? "" : digest,
  };
}

export function staticUserInstructions(
  container: Pick<AlsContext, "get">,
  stack?: HarnessStack,
): readonly StaticUserInstruction[] {
  if (stack !== undefined) {
    const bound = stack.layers.flatMap((layer) => layerUserInstructions.get(layer) ?? []);
    if (bound.length > 0 || stack.layers.some((layer) => layerUserInstructions.has(layer))) {
      return bound;
    }
  }
  return extractStaticUserInstructions(compiledBundleOf(container)?.resolvedAgent.instructions);
}
