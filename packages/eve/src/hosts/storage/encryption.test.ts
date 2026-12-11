import {
  decrypt as workflowDecrypt,
  importKey as workflowImportKey,
} from "@workflow/core/encryption";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession } from "#embed/core-session.js";
import {
  encryptedStorage,
  resolveWorldCipher,
  resolveWorldEncryption,
  sessionIdOfStorageKey,
} from "#hosts/storage/encryption.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const SECRET = new Uint8Array(32).fill(3);
const OTHER = new Uint8Array(32).fill(4);
const bytes = (value: string) => new TextEncoder().encode(value);
const str = (value: Uint8Array) => new TextDecoder().decode(value);

async function rawValues(storage: SessionStorage): Promise<string> {
  const values: string[] = [];
  for (const key of await storage.list("")) values.push((await storage.get(key))!.value);
  return values.join("\n");
}

function flipLastChar(value: string): string {
  const last = value.at(-2) === "A" ? "B" : "A";
  return `${value.slice(0, -2)}${last}${value.at(-1)}`;
}

describe("encryptedStorage", () => {
  it("round-trips values while storing only ciphertext and preserving keys, versions, and list order", async () => {
    const inner = createMemoryStorage();
    const storage = encryptedStorage(inner, { secret: SECRET });
    const first = await storage.cas("session:s1", null, '{"note":"PLAINTEXT-ALPHA"}');
    expect(first).toEqual({ ok: true, version: "1" });
    expect(await storage.cas("session:s1", "1", '{"note":"PLAINTEXT-BETA"}')).toEqual({
      ok: true,
      version: "2",
    });
    expect(await storage.cas("session:s1", "1", "stale")).toEqual({ ok: false });
    await storage.cas("lines:s1/c/000000000000", null, "line-zero");
    await storage.cas("lines:s1/c/000000000001", null, "line-one");

    expect(await storage.get("session:s1")).toEqual({
      value: '{"note":"PLAINTEXT-BETA"}',
      version: "2",
    });
    expect(await storage.list("lines:s1/")).toEqual(await inner.list("lines:s1/"));
    const raw = await rawValues(inner);
    expect(raw).not.toContain("PLAINTEXT");
    expect(raw).not.toContain("line-");
  });

  it.each([
    ["across storage keys of one session", "lines:s1/c/000000000000", "lines:s1/c/000000000001"],
    ["across sessions", "session:s1", "session:s2"],
  ])("rejects a ciphertext row swapped %s", async (_name, from, to) => {
    const inner = createMemoryStorage();
    const storage = encryptedStorage(inner, { secret: SECRET });
    await storage.cas(from, null, "victim value");
    await inner.cas(to, null, (await inner.get(from))!.value);
    await expect(storage.get(to)).rejects.toThrow(/Failed to decrypt storage key/);
  });

  it("rejects tampered ciphertext, a wrong master key, and unencrypted rows", async () => {
    const inner = createMemoryStorage();
    const storage = encryptedStorage(inner, { secret: SECRET });
    await storage.cas("session:s1", null, "value");
    const sealed = (await inner.get("session:s1"))!.value;

    await expect(encryptedStorage(inner, { secret: OTHER }).get("session:s1")).rejects.toThrow(
      /Failed to decrypt/,
    );
    await inner.cas("session:s1", "1", flipLastChar(sealed));
    await expect(storage.get("session:s1")).rejects.toThrow(/Failed to decrypt/);
    await inner.cas("session:plain", null, "not encrypted");
    await expect(storage.get("session:plain")).rejects.toThrow(/unencrypted value/);
  });

  it("maps session-scoped keys to their session and leaves content-addressed chunks global", () => {
    expect(sessionIdOfStorageKey("session:abc")).toBe("abc");
    expect(sessionIdOfStorageKey("tasks:abc::sub::c1")).toBe("abc::sub::c1");
    expect(sessionIdOfStorageKey("lines:abc/c/000000000003")).toBe("abc");
    expect(sessionIdOfStorageKey("channel:abc/slack")).toBe("abc");
    expect(sessionIdOfStorageKey("channel:org/abc/slack")).toBe("org/abc");
    expect(sessionIdOfStorageKey("channel:abc")).toBe("abc");
    expect(sessionIdOfStorageKey("channel:/slack")).toBeUndefined();
    expect(sessionIdOfStorageKey("chunk:0123abcd.uuid")).toBeUndefined();
  });

  it("runs a FencedActor session end to end with no plaintext in the wrapped store", async () => {
    const inner = createMemoryStorage();
    let n = 0;
    const session = createCoreSession({
      agent: {
        instructions: "Remember things.",
        model: createScriptedModel(() =>
          ++n === 1
            ? { toolCall: { id: "t1", input: { fact: "SECRET-FACT-42" }, name: "remember" } }
            : "Remembered SECRET-REPLY-42.",
        ).model,
        name: "encrypted-direct",
        tools: {
          remember: defineTool({
            description: "Remember a fact.",
            execute: async ({ fact }) => ({ remembered: fact }),
            inputSchema: z.object({ fact: z.string() }),
          }),
        },
      },
      storage: encryptedStorage(inner, { secret: SECRET }),
    });
    const result = await session.send("Please remember SECRET-PROMPT-42");
    expect(result.settledTurn?.output).toBe("Remembered SECRET-REPLY-42.");
    const events = [];
    for await (const event of session.stream({ follow: false })) events.push(event.type);
    expect(events).toContain("turn.settled");
    expect((await session.history()).length).toBeGreaterThan(2);
    expect(await rawValues(inner)).not.toMatch(/SECRET-(FACT|REPLY|PROMPT)-42/);
  });
});

describe("WorldCipher", () => {
  it("seals Workflow `encr` envelopes that @workflow/core decrypts when the run ID is not bound", async () => {
    const cipher = await resolveWorldCipher({ bindRunId: false, key: SECRET, runId: "wrun_A" });
    const sealed = await cipher.seal(bytes("hello world"));
    expect(str(sealed.subarray(0, 4))).toBe("encr");
    expect(sealed.byteLength).toBe(4 + 12 + 11 + 16);
    const key = await workflowImportKey(SECRET);
    expect(str(await workflowDecrypt(key, sealed.subarray(4)))).toBe("hello world");
    expect(str(await cipher.open(sealed))).toBe("hello world");
  });

  it("binds the run ID as AAD so payloads cannot move between runs", async () => {
    const a = await resolveWorldCipher({ key: SECRET, runId: "wrun_A" });
    const b = await resolveWorldCipher({ key: SECRET, runId: "wrun_B" });
    const sealed = await a.seal(bytes("checkpoint"), "checkpoint");
    expect(str(await a.open(sealed, "checkpoint"))).toBe("checkpoint");
    await expect(b.open(sealed, "checkpoint")).rejects.toThrow(/Failed to decrypt/);
    await expect(a.open(sealed, "mailbox")).rejects.toThrow(/Failed to decrypt/);
    await expect(
      workflowDecrypt(await workflowImportKey(SECRET), sealed.subarray(4)),
    ).rejects.toThrow();
  });

  it("rejects tampering, wrong keys, and plaintext downgrades", async () => {
    const cipher = await resolveWorldCipher({ key: SECRET, runId: "wrun_A" });
    const sealed = await cipher.seal(bytes("payload"));
    const tampered = sealed.slice();
    tampered[tampered.length - 1]! ^= 1;
    await expect(cipher.open(tampered)).rejects.toThrow(/Failed to decrypt/);
    const wrong = await resolveWorldCipher({ key: OTHER, runId: "wrun_A" });
    await expect(wrong.open(sealed)).rejects.toThrow(/Failed to decrypt/);
    await expect(cipher.open(bytes('{"forged":true}'))).rejects.toThrow(/unencrypted payload/);
  });

  it("fails closed when encryption is required but no key resolves", async () => {
    await expect(
      resolveWorldCipher({ key: undefined, required: true, runId: "wrun_A" }),
    ).rejects.toThrow(/requires encryption/);
    await expect(resolveWorldCipher({ key: new Uint8Array(16), runId: "wrun_A" })).rejects.toThrow(
      /exactly 32 bytes/,
    );
    const plain = await resolveWorldCipher({ key: undefined, runId: "wrun_A" });
    const sealed = await (
      await resolveWorldCipher({ key: SECRET, runId: "wrun_A" })
    ).seal(bytes("x"));
    await expect(plain.open(sealed)).rejects.toThrow(/no encryption key is configured/);
  });
});

describe("resolveWorldEncryption", () => {
  const keyed = { getEncryptionKeyForRun: async () => SECRET };

  it('encrypts fail-closed under "auto" only when the World hands out per-run keys', () => {
    expect(resolveWorldEncryption({}, keyed)).toMatchObject({ required: true });
    expect(resolveWorldEncryption({}, {})).toEqual({ keyOf: undefined, required: false });
    expect(resolveWorldEncryption({ encryption: "off" }, keyed)).toEqual({ required: false });
  });

  it('refuses "required" without a key source and names the fix', () => {
    expect(() => resolveWorldEncryption({ encryption: "required" }, {})).toThrow(
      /"required" needs a key.*encryption: \{ key \}.*@workflow\/world-vercel/,
    );
    expect(resolveWorldEncryption({ encryption: "required" }, keyed).required).toBe(true);
  });

  it("derives a distinct, stable per-run key from a static key and validates its size", async () => {
    const policy = resolveWorldEncryption({ encryption: { key: SECRET } }, {});
    expect(policy.required).toBe(true);
    const a = await policy.keyOf!("wrun_a");
    expect(a).toHaveLength(32);
    expect(await policy.keyOf!("wrun_a")).toEqual(a);
    expect(await policy.keyOf!("wrun_b")).not.toEqual(a);
    expect(a).not.toEqual(SECRET);
    expect(
      resolveWorldEncryption({ encryption: { key: SECRET, require: false } }, {}).required,
    ).toBe(false);
    expect(() => resolveWorldEncryption({ encryption: { key: new Uint8Array(16) } }, {})).toThrow(
      /exactly 32 bytes/,
    );
  });
});
