import { SessionIdKey } from "#context/keys.js";
import { sessionOffersTasks } from "#execution/catalog/step-catalog.js";
import { withTaskTools } from "#execution/tasks/model-step.js";
import { FINAL_REPLY_TASK_SYSTEM_BLOCK, TASK_SYSTEM_BLOCK } from "#execution/tasks/render.js";
import { cachedSlot, readSlot } from "#definitions/cached-slot.js";
import type {
  HarnessLayer,
  InternalLayerRun,
  StepInfo,
  ToolEntry,
} from "#definitions/harness/stack.js";

const SPEC = { id: "eve.builtins", label: "eve's builtins" };

function hasSessionTasks(step: StepInfo): boolean {
  const tasks = step.view?.().projection.view.tasks ?? {};
  return Object.keys(tasks).length > 0;
}

async function hasTasks(run: InternalLayerRun): Promise<boolean> {
  const step = run.where.step;
  if (step === undefined) return false;
  const active = hasSessionTasks(step);
  if (run.container.get(SessionIdKey) === undefined) return active;
  const previous = readSlot(run.container, SPEC.id);
  if (previous?.value === true) return true;
  if (!active && previous === undefined) return false;
  const kept = await cachedSlot(run, SPEC, (_evaluation, prev) =>
    prev === true || active ? { value: true } : null,
  );
  return active || kept?.value === true;
}

export function builtinsLayerFor(options?: {
  readonly hasDynamicSubagents?: boolean;
}): HarnessLayer {
  const hasDynamicSubagents = options?.hasDynamicSubagents === true;
  return {
    ...SPEC,
    resolveAnnouncements: async (run, below) => {
      const existing = await below();
      const step = run.where.step;
      if (step === undefined || !(await hasTasks(run))) return existing;
      const variant = step.finalReplyOnly ? "final-reply" : "root";
      const block = step.finalReplyOnly ? FINAL_REPLY_TASK_SYSTEM_BLOCK : TASK_SYSTEM_BLOCK;
      return {
        ...existing,
        "eve.tasks": {
          initial: "",
          kind: "context.state",
          render: () => block,
          value: variant,
        },
      };
    },
    resolveTools: async (run, below) => {
      const tools = await below();
      const step = run.where.step;
      if (step === undefined) return tools;
      const offers =
        (await hasTasks(run)) ||
        sessionOffersTasks({
          hasDynamicSubagents,
          session: step.session,
          tools: [...tools.entries.values()].map(({ definition }) => definition),
        });
      if (!offers) return tools;
      const definitions = new Map(
        [...tools.entries].map(([name, entry]) => [name, entry.definition]),
      );
      const added = [...withTaskTools(definitions)].filter(([name]) => !tools.entries.has(name));
      return {
        ...tools,
        entries: new Map([
          ...tools.entries,
          ...added.map(([name, definition]): [string, ToolEntry] => [name, { definition }]),
        ]),
      };
    },
  };
}

export const builtinsLayer: HarnessLayer = builtinsLayerFor();
