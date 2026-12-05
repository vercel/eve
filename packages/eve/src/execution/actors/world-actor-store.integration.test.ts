// @linux-only: the local world keeps its log in a SQLite file on disk
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createWorld } from "#compiled/@workflow/world-local/index.js";
import { defineActorsConformanceSuite } from "#execution/actors/actors.conformance.js";
import { worldSessions } from "#execution/actors/world-sessions.js";

defineActorsConformanceSuite("world(local)", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "eve-world-actors-"));
  return worldSessions(async () => createWorld({ dataDir }), { deploymentId: "conformance" })
    .actors;
});

describe("worldActorStore encryption key lookup recovery", () => {
  it("evicts a failed key lookup and replays the skipped event on retry", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "eve-world-actors-key-retry-"));
    const keyBytes = new Uint8Array(32).fill(7);
    const writerWorld = {
      ...createWorld({ dataDir }),
      getEncryptionKeyForRun: async () => keyBytes,
    };
    const writer = worldSessions(async () => writerWorld, { deploymentId: "writer" }).actors;
    await writer.deliver("session:encrypted", { kind: "command", payload: { text: "hello" } });

    let attempts = 0;
    const readerWorld = {
      ...createWorld({ dataDir }),
      getEncryptionKeyForRun: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient key lookup failure");
        return keyBytes;
      },
    };
    const reader = worldSessions(async () => readerWorld, { deploymentId: "reader" }).actors;

    await expect(
      reader.activate("session:encrypted", async (activation) => {
        await activation.readInbox(0);
      }),
    ).rejects.toThrow("transient key lookup failure");

    let inbox: readonly unknown[] = [];
    await reader.activate("session:encrypted", async (activation) => {
      inbox = await activation.readInbox(0);
    });
    expect(attempts).toBe(2);
    expect(inbox).toEqual([
      expect.objectContaining({ kind: "command", payload: { text: "hello" }, seq: 1 }),
    ]);
  });
});
