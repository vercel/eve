import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession } from "#embed/core-session.js";
import { encryptedStorage } from "#hosts/storage/encryption.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

async function runSession(encrypted: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "eve-encrypted-sqlite-"));
  dirs.push(dir);
  const tag = `${encrypted ? "ENC" : "PLAIN"}-${crypto.randomUUID().slice(0, 8)}`;
  const secrets = [`PROMPT-${tag}`, `FACT-${tag}`, `REPLY-${tag}`];
  const sqlite = createSqliteStorage(join(dir, "eve.db"));
  const storage = encrypted
    ? encryptedStorage(sqlite, { secret: new Uint8Array(32).fill(9) })
    : sqlite;
  let n = 0;
  const session = createCoreSession({
    agent: {
      instructions: "Remember things.",
      model: createScriptedModel(() =>
        ++n === 1
          ? { toolCall: { id: "t1", input: { fact: secrets[1]! }, name: "remember" } }
          : `Done: ${secrets[2]}`,
      ).model,
      name: "encrypted-sqlite",
      tools: {
        remember: defineTool({
          description: "Remember a fact.",
          execute: async ({ fact }) => ({ remembered: fact }),
          inputSchema: z.object({ fact: z.string() }),
        }),
      },
    },
    storage,
  });
  const result = await session.send(`Please remember ${secrets[0]}`);
  expect(result.settledTurn?.output).toBe(`Done: ${secrets[2]}`);
  expect((await session.history()).length).toBeGreaterThan(2);
  const raw = Buffer.concat(readdirSync(dir).map((file) => readFileSync(join(dir, file))));
  sqlite.close?.();
  return secrets.map((secret) => raw.includes(Buffer.from(secret)));
}

describe("encryptedStorage over SQLite", () => {
  it("leaves zero plaintext in the raw database and WAL files, while the same scan finds it unencrypted", async () => {
    expect(await runSession(true)).toEqual([false, false, false]);
    expect(await runSession(false)).toEqual([true, true, true]);
  });
});
