import type { ContextReader } from "#context/key.js";
import { sessionDefinitions } from "#definitions/agent.js";
import type { Harness, HarnessDefinition } from "#shared/harness-definition.js";

export interface HarnessLayer {
  readonly definition: HarnessDefinition;
  readonly label: string;
  readonly namespace?: string;
}

export interface HarnessStack {
  readonly layers: readonly HarnessLayer[];
  readonly naked: boolean;
}

export const EMPTY_STACK: HarnessStack = { layers: [], naked: false };

export function stackOf(
  harnesses: readonly {
    readonly label: string;
    readonly harness: Harness;
    readonly namespace?: string;
  }[],
): HarnessStack {
  const layers: HarnessLayer[] = [];
  for (const { harness, label, namespace } of harnesses) {
    for (const definition of harness.layers) {
      layers.push({ definition, label, ...(namespace !== undefined && { namespace }) });
      if (definition.extends === false) return { layers, naked: true };
    }
  }
  return { layers, naked: false };
}

export async function sessionHarness(ctx: Pick<ContextReader, "get">): Promise<HarnessStack> {
  const layers = (await sessionDefinitions(ctx))
    .flatMap((definition) => (definition.layer === undefined ? [] : [definition.layer]))
    .reverse();
  if (layers.length === 0) return EMPTY_STACK;
  return { layers, naked: layers.some((layer) => layer.definition.extends === false) };
}

export type StageName = "model" | "tools" | "instructions" | "context" | "request" | "compact";

export function hasStage(stack: HarnessStack, stage: StageName): boolean {
  return stack.layers.some((layer) => typeof layer.definition[stage] === "function");
}

type StageFn<C, T> = (ctx: C, below: () => Promise<T>) => T | Promise<T>;

function stageFn<C, T>(value: unknown): StageFn<C, T> | undefined {
  return typeof value === "function" ? (value as StageFn<C, T>) : undefined;
}

export async function runStage<C, T>(
  stack: HarnessStack,
  stage: StageName,
  ctx: () => C | Promise<C>,
  bottom: () => Promise<T>,
): Promise<T> {
  const functions = stack.layers.flatMap((layer) => {
    const fn = stageFn<C, T>(layer.definition[stage]);
    return fn === undefined ? [] : [{ fn, label: layer.label }];
  });
  if (functions.length === 0) return await bottom();
  const made = await ctx();
  const below = (index: number): (() => Promise<T>) => {
    let result: Promise<T> | undefined;
    return () =>
      (result ??= Promise.resolve().then(() => {
        const layer = functions[index];
        return layer === undefined ? bottom() : layer.fn(made, below(index + 1));
      }));
  };
  return await below(0)();
}
