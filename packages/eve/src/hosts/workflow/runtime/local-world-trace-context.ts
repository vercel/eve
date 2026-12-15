import { context as otelContext, ROOT_CONTEXT } from "#compiled/@opentelemetry/api/index.js";
import type { World } from "#compiled/@workflow/world/index.js";

export function detachLoopbackQueueTraceContext<TWorld extends World>(world: TWorld): TWorld {
  if (world.queueAuthMode !== "loopback") return world;
  if (typeof world.queue === "function") {
    const enqueue = world.queue.bind(world);
    world.queue = (...args) => otelContext.with(ROOT_CONTEXT, () => enqueue(...args));
  }
  if (typeof world.queueBatch === "function") {
    const enqueueBatch = world.queueBatch.bind(world);
    world.queueBatch = (...args) => otelContext.with(ROOT_CONTEXT, () => enqueueBatch(...args));
  }
  if (typeof world.start === "function") {
    const start = world.start.bind(world);
    world.start = () => otelContext.with(ROOT_CONTEXT, () => start());
  }
  return world;
}
