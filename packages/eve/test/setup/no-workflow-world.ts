const WORLD_CACHE_KEYS = [
  Symbol.for("@workflow/world//cache"),
  Symbol.for("@workflow/world//stubbedCache"),
] as const;

const WORLD_PROMISE_KEYS = [
  Symbol.for("@workflow/world//cachePromise"),
  Symbol.for("@workflow/world//stubbedCachePromise"),
] as const;

const noWorkflowWorld = new Proxy(
  {},
  {
    get(_target, property) {
      if (property === "then" || typeof property === "symbol") return undefined;
      throw new Error(
        `This test accessed the Workflow World (${String(property)}) in the fast integration tier. Update packages/eve/test/setup/workflow-use.ts so it runs in a Workflow project.`,
      );
    },
  },
);

const store = globalThis as Record<symbol, unknown>;
for (const key of WORLD_CACHE_KEYS) store[key] = noWorkflowWorld;
for (const key of WORLD_PROMISE_KEYS) store[key] = undefined;
