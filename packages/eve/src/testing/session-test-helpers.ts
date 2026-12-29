import { expect, vi } from "vitest";
import { activeTurn } from "#protocol/session-projection/selectors.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { loadHistoryChunks } from "#hosts/fenced/session-record.js";
import { createRunIo, requireFencedWorld } from "#hosts/world/world-actor-io.js";
import { resolveInstalledOrDefaultWorld } from "#hosts/world/world-resolve.js";

async function loadWorldActorCheckpoint(runId: string) {
  const { release, world } = await resolveInstalledOrDefaultWorld();
  try {
    const specVersion = requireFencedWorld(world);
    const io = createRunIo({ world }, specVersion);
    const handle = await io.open(runId, false);
    if (handle === undefined) return undefined;
    const view = await io.load(handle);
    if (view.record === undefined) return undefined;
    return { handle, record: view.record };
  } finally {
    await release?.();
  }
}

export async function waitForParkedTurnStep(runId: string, count = 1): Promise<void> {
  await vi.waitFor(
    async () => {
      const loaded = await loadWorldActorCheckpoint(runId);
      expect(loaded).toBeDefined();
      const { record } = loaded!;
      expect(record.ownerId).toBeUndefined();
      const view = storedProjection(record.state).view;
      expect(activeTurn(view)).toBeUndefined();
      expect(view.session.turnCount).toBeGreaterThanOrEqual(count);
    },
    { timeout: 10_000 },
  );
}

export async function readStoredTurnState(runId: string): Promise<Record<string, unknown>> {
  return await vi.waitFor(
    async () => {
      const loaded = await loadWorldActorCheckpoint(runId);
      expect(loaded).toBeDefined();
      const { handle, record } = loaded!;
      expect(record.ownerId).toBeUndefined();
      const history = [
        ...(await loadHistoryChunks(handle.chunks, record.historyChunkIds)),
        ...(record.historyTail ?? []),
      ];
      return {
        compaction: record.compaction,
        ...(record.harnessState !== undefined && { harnessState: record.harnessState }),
        history,
        ...(record.state !== undefined && { state: record.state }),
        ...(record.userState !== undefined && { userState: record.userState }),
      };
    },
    { timeout: 10_000 },
  );
}
