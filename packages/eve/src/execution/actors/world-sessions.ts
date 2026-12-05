import type { World } from "#compiled/@workflow/world/index.js";
import { actorEngine } from "#execution/actors/store-actors.js";
import { worldActorStore } from "#execution/actors/world-actor-store.js";
import type { Sessions } from "#platform/entities.js";

export function worldSessions(
  resolveWorld: () => Promise<World>,
  options: {
    readonly deploymentId: string;
    readonly keepAlive?: Sessions["keepAlive"];
  },
): Sessions {
  const store = worldActorStore(resolveWorld, { deploymentId: options.deploymentId });
  return {
    actors: actorEngine(store),
    chunks: store.chunks,
    ...(options.keepAlive !== undefined && { keepAlive: options.keepAlive }),
  };
}

export interface LocalWorldSessionsOptions {
  readonly dataDir?: string;
}

export function localWorldSessions(options: LocalWorldSessionsOptions = {}): Sessions {
  const dataDir = options.dataDir ?? ".eve/sessions";
  return worldSessions(
    async () => {
      const { createWorld } = await import("#compiled/@workflow/world-local/index.js");
      return createWorld({ dataDir });
    },
    { deploymentId: "eve-local-world" },
  );
}
