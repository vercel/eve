import type { HarnessSession, HarnessSessionBase, StepResult } from "#harness/types.js";
import { type ContextContainer, contextStorage } from "#context/container.js";
import type { ContextKey } from "#context/key.js";
import type { FrameworkContextProvider } from "#execution/session/step-scope/provider.js";
import { connectionProvider } from "#execution/session/step-scope/providers/connection.js";
import { sandboxProvider } from "#execution/session/step-scope/providers/sandbox.js";
import { sessionProvider } from "#execution/session/step-scope/providers/session.js";

const frameworkProviders: readonly FrameworkContextProvider<any>[] = [
  sessionProvider,
  connectionProvider,
  sandboxProvider,
];

interface ContextScopeResult<T, S extends HarnessSessionBase> {
  readonly result: T;
  readonly session: S;
}

interface ContextScopeOptions {
  readonly drain?: () => Promise<void>;
  readonly reuse?: ReadonlyMap<ContextKey<any>, unknown>;
}

export async function withContextScope<T, S extends HarnessSessionBase>(
  ctx: ContextContainer,
  session: S,
  callback: (session: S) => Promise<ContextScopeResult<T, S>>,
  options: ContextScopeOptions = {},
): Promise<ContextScopeResult<T, S>> {
  const createdProviders: FrameworkContextProvider<any>[] = [];
  const reuse = options.reuse;

  ctx.clearVirtualContext();

  try {
    for (const provider of frameworkProviders) {
      if (reuse !== undefined && reuse.has(provider.key)) {
        const reused = reuse.get(provider.key);
        if (reused !== undefined) {
          ctx.setVirtualContext(provider.key, reused);
          createdProviders.push(provider);
        }
        continue;
      }
      const result = await provider.create(ctx, session);
      if (result !== undefined) {
        ctx.setVirtualContext(provider.key, result.value);
        createdProviders.push(provider);
      }
    }
    if (reuse !== undefined) {
      for (const [key, value] of reuse) {
        if (value !== undefined && ctx.get(key) === undefined) {
          ctx.setVirtualContext(key, value);
        }
      }
    }

    const scopeResult = await contextStorage
      .run(ctx, () => callback(session))
      .finally(() => options.drain?.());

    let committed = scopeResult.session;
    for (const provider of createdProviders) {
      if (provider.commit !== undefined) {
        committed = await provider.commit(ctx.require(provider.key), committed);
      }
    }

    if (committed === scopeResult.session) {
      return scopeResult;
    }

    return { result: scopeResult.result, session: committed };
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const provider of createdProviders.toReversed()) {
      if (provider.rollback === undefined) continue;
      try {
        await provider.rollback(ctx.require(provider.key), error);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        "Framework context rollback did not complete.",
        { cause: error },
      );
    }
    throw error;
  } finally {
    for (const provider of createdProviders.toReversed()) {
      await provider.dispose?.(ctx.require(provider.key));
    }
  }
}

export async function runStep(
  ctx: ContextContainer,
  harnessSession: HarnessSession,
  callback: (session: HarnessSession) => Promise<StepResult>,
  options?: ContextScopeOptions,
): Promise<StepResult> {
  const scoped = await withContextScope(
    ctx,
    harnessSession,
    async (enriched) => {
      const result = await callback(enriched);
      return { result, session: result.session };
    },
    options,
  );
  return { ...scoped.result, session: scoped.session };
}
