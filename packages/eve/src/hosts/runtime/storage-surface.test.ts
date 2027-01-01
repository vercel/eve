import { describe, expect, it } from "vitest";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import * as serverStorage from "../../public/experimental/agent/storage/index.js";

const KEY = new Uint8Array(32).fill(9);

describe("embedded storage encryption", () => {
  it("validates kv() and indexedDb() encryption configs exclusively requiring key", () => {
    const adapter = createMemoryStorage();

    expect(() => serverStorage.kv(adapter, { encryption: { key: KEY } })).not.toThrow();
    expect(() => serverStorage.indexedDb({ encryption: { key: KEY } })).not.toThrow();

    const invalidConfigs: readonly unknown[] = [
      {},
      { getKey: async () => KEY },
      { getKey: async () => KEY, key: KEY },
      { required: true },
      { key: KEY, required: false },
      "auto",
      null,
      [],
    ];

    for (const encryption of invalidConfigs) {
      expect(() =>
        serverStorage.kv(adapter, {
          encryption: encryption as never,
        }),
      ).toThrow(/KV storage encryption/);
      expect(() =>
        serverStorage.indexedDb({
          encryption: encryption as never,
        }),
      ).toThrow(/KV storage encryption/);
    }
  });

  it("validates vercel() encryption modes and exclusive key/getKey configs", () => {
    expect(() => serverStorage.vercel()).not.toThrow();
    expect(() => serverStorage.vercel({ encryption: "auto" })).not.toThrow();
    expect(() => serverStorage.vercel({ encryption: "required" })).not.toThrow();
    expect(() => serverStorage.vercel({ encryption: "off" })).not.toThrow();
    expect(() => serverStorage.vercel({ encryption: { key: KEY } })).not.toThrow();
    expect(() => serverStorage.vercel({ encryption: { getKey: async () => KEY } })).not.toThrow();
    const invalidConfigs: readonly unknown[] = [
      {},
      { required: true },
      { getKey: async () => KEY, key: KEY },
      { getKey: "not-a-function" },
      "invalid-mode",
      null,
      [],
    ];

    for (const encryption of invalidConfigs) {
      expect(() =>
        serverStorage.vercel({
          encryption: encryption as never,
        }),
      ).toThrow(/vercel\(\{ encryption/);
    }
  });
});
