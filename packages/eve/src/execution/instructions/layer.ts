import type { AlsContext } from "#context/container.js";
import { HistoryStateKey } from "#context/keys.js";
import type { Announcement } from "#harness/announcements.js";
import type { InstructionsDefinition } from "#definitions/authoring/instructions.js";
import {
  agentInstructionsOf,
  renderInstructionsBlock,
  type StaticInstructionEntry,
} from "#compiler/stack/compose-prompt.js";
import type { ResolvedDynamicDefinition } from "#compiler/types.js";
import type { RuntimeTurnAgent } from "#models/bootstrap.js";
import { createWorkspacePromptSection } from "#execution/workspace/spec.js";
import { WORKSPACE_ROOT } from "#sandbox/workspace-types.js";
import { normalizeInstructionsDefinition } from "#internal/authored-guards.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import { isBrandedInstructionsEntry } from "#shared/instructions-definition.js";
import {
  authoredEvaluate,
  digestOf,
  dynamicLayer,
  mergeAnnouncements,
} from "#definitions/cached-slot.js";
import { isOwned } from "#definitions/harness/state-store.js";
import {
  section,
  SECTION_ORDER,
  type HarnessLayer,
  type HarnessStack,
  type Section,
} from "#definitions/harness/stack.js";

export type { StaticInstructionEntry } from "#compiler/stack/compose-prompt.js";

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
  entries: readonly StaticInstructionEntry[] | undefined,
): readonly StaticUserInstruction[] {
  return (entries ?? []).flatMap((entry) => {
    const content = entry.content.trim();
    return entry.role === "user" && content.length > 0
      ? [{ content, key: `eve.instructions:${entry.name}` }]
      : [];
  });
}

export function instructionsLayerFor(
  instructions?: readonly StaticInstructionEntry[],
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
    resolveSystem: async (_run, below) => {
      const lower = await below();
      const block = closedSystemBlock;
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

export interface WorkspaceHarnessOptions {
  readonly resolveHostCwd?: () => Promise<string | undefined>;
  readonly sandboxProvider?: string;
  readonly workspaceSpec?: RuntimeTurnAgent["workspaceSpec"];
}

export function createWorkspaceHarness(options?: WorkspaceHarnessOptions): Harness {
  const workspaceText =
    options?.workspaceSpec === undefined
      ? undefined
      : createWorkspacePromptSection(options.workspaceSpec);
  const provider = options?.sandboxProvider;
  const needsCwd =
    provider !== undefined &&
    (STATIC_WORKSPACE_ROOT_PROVIDERS.has(provider) ||
      (provider === "host" && options?.resolveHostCwd !== undefined));
  return defineHarness({
    async instructions(ctx, below) {
      const cwdPromise = needsCwd
        ? ctx.getTools().then((tools) => {
            const hasSandboxTool = Object.keys(tools).some((name) => SANDBOX_TOOL_NAMES.has(name));
            return hasSandboxTool
              ? STATIC_WORKSPACE_ROOT_PROVIDERS.has(provider)
                ? WORKSPACE_ROOT
                : options?.resolveHostCwd?.()
              : undefined;
          })
        : Promise.resolve(undefined);
      const [blocks, cwd] = await Promise.all([below(), cwdPromise]);
      const parts = [
        ...(cwd === undefined ? [] : [`Current working directory: ${cwd}`]),
        ...(workspaceText === undefined ? [] : [workspaceText]),
      ];
      if (parts.length === 0) return blocks;
      const addition = parts.join("\n\n");
      if (blocks.length === 0) return [{ text: addition }];
      const first = blocks[0]!;
      return blocks.with(0, { ...first, text: `${first.text}\n\n${addition}` });
    },
  });
}

export function dynamicInstructionsLayer(
  resolver: ResolvedDynamicDefinition<"instructions">,
): HarnessLayer {
  const id = `instructions:${resolver.slug}`;
  const evaluate = authoredEvaluate(resolver.evaluate);
  return dynamicLayer(
    { id, label: resolver.logicalPath },
    async (evaluation) => ({ value: instructionOf(resolver, await evaluate(evaluation)) }),
    {
      announcements: (lower, kept, run) => {
        const value = kept?.value;
        if (value === undefined) return lower;
        const instruction = value as Instruction | null;
        if (instruction?.role !== "user") {
          const previous = (run.where.call?.historyState ?? run.container.get(HistoryStateKey))
            ?.announcements?.[id];
          if (previous === undefined || previous === "") return lower;
          return mergeAnnouncements(lower, { [id]: userInstruction(undefined, "") });
        }
        return mergeAnnouncements(lower, {
          [id]: userInstruction(instruction.content, kept?.digest ?? digestOf(value)),
        });
      },
      system: (lower, kept) => {
        const instruction = kept?.value as Instruction | null | undefined;
        if (instruction?.role !== "system" || instruction.content === "") return lower;
        const next = section(id, instruction.content, {
          order: SECTION_ORDER.dynamicInstructions,
          part: "own",
        });
        if (isOwned(lower)) {
          (lower as Section[]).push(next);
          return lower;
        }
        return [...lower, next];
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
  _container: Pick<AlsContext, "get">,
  stack?: HarnessStack,
): readonly StaticUserInstruction[] {
  if (stack !== undefined) {
    const bound = stack.layers.flatMap((layer) => layerUserInstructions.get(layer) ?? []);
    if (bound.length > 0 || stack.layers.some((layer) => layerUserInstructions.has(layer))) {
      return bound;
    }
  }
  return [];
}
