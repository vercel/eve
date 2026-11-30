import { describe, expect, it } from "vitest";

import { sessionAddress } from "#execution/durable.js";
import { isPlatformDeclaration } from "#platform/declaration.js";
import { createMemorySessionStorage, storageToSessionStore } from "#platform/storage-engine.js";
import {
  experimental_definePlatform,
  experimental_engine,
  experimental_memory,
  experimental_store,
  experimental_vercel,
  experimental_workflow,
} from "#public/platform/index.js";

describe("createMemorySessionStorage", () => {
  it("supports get, set, delete, and atomic setIfAbsent", async () => {
    const storage = createMemorySessionStorage();
    const opts = { shard: "s1" };

    expect(await storage.get("k1", opts)).toBeUndefined();
    expect(await storage.setIfAbsent!("k1", "v1", opts)).toBe(true);
    expect(await storage.setIfAbsent!("k1", "v2", opts)).toBe(false);
    expect(await storage.get("k1", opts)).toBe("v1");

    await storage.set("k1", "v3", opts);
    expect(await storage.get("k1", opts)).toBe("v3");

    await storage.delete("k1", opts);
    expect(await storage.get("k1", opts)).toBeUndefined();
  });
});

describe("storageToSessionStore", () => {
  it("maps SessionStore operations onto the 3-method string KV with shard hints", async () => {
    const shards = new Set<string>();
    const inner = createMemorySessionStorage();
    const store = storageToSessionStore({
      get: (key, opts) => {
        shards.add(opts.shard);
        return inner.get(key, opts);
      },
      set: (key, value, opts) => {
        shards.add(opts.shard);
        return inner.set(key, value, opts);
      },
      delete: (key, opts) => {
        shards.add(opts.shard);
        return inner.delete(key, opts);
      },
      setIfAbsent: (key, value, opts) => {
        shards.add(opts.shard);
        return inner.setIfAbsent!(key, value, opts);
      },
    });
    const start = {
      sessionId: "s1",
      entry: {
        kind: "channel" as const,
        channel: "eve",
        sessionId: "s1",
        text: "hello",
      },
      config: { model: "mock" },
    };

    expect(await store.begin(start as never)).toBe(true);
    expect(await store.begin(start as never)).toBe(false);
    expect(await store.status("s1")).toBe("running");

    const addr = sessionAddress("s1");
    expect(await store.claim("s1", [addr], false)).toEqual({ claimed: true });
    expect(await store.claim("s2", [addr], false)).toEqual({ claimed: false, heldBy: "s1" });
    expect(await store.claim("s2", [addr], true)).toEqual({ claimed: true });
    expect(await store.sessionFor(addr)).toBe("s2");

    const seq1 = await store.enqueue("s1", {
      id: "d1",
      body: { kind: "deliver", to: addr, payload: { text: "hi" } },
    });
    const seq1Dup = await store.enqueue("s1", {
      id: "d1",
      body: { kind: "deliver", to: addr, payload: { text: "hi" } },
    });
    expect(seq1).toBe(1);
    expect(seq1Dup).toBe(1);

    const items = await store.itemsAfter("s1", 0, 10);
    expect(items).toHaveLength(1);
    expect(items[0]!.seq).toBe(1);

    expect(await store.streams.tail("s1")).toBe(-1);
    await store.streams.append("s1", 0, ['{"ok":true}']);
    expect(await store.streams.tail("s1")).toBe(0);
    await expect(store.streams.append("s1", 0, ['{"dup":true}'])).rejects.toThrow(
      "Stream position 0 already exists",
    );
    await store.streams.close("s1");
    const lines = [];
    for await (const line of store.streams.read("s1", 0)) {
      lines.push(line);
    }
    expect(lines).toEqual([{ position: 0, line: '{"ok":true}' }]);

    const blob = new TextEncoder().encode("large-payload");
    const blobId = await store.content.put("s1", blob);
    expect(new TextDecoder().decode(await store.content.get("s1", blobId))).toBe("large-payload");
    await store.content.delete("s1");
    await expect(store.content.get("s1", blobId)).rejects.toThrow("Missing session content");

    expect(shards).toEqual(new Set(["s1", "addresses"]));
  });
});

describe("public experimental_definePlatform", () => {
  it("accepts empty config, extends vercel, and store/memory/workflow/engine strategies", () => {
    expect(isPlatformDeclaration(experimental_definePlatform())).toBe(true);
    expect(
      isPlatformDeclaration(experimental_definePlatform({ extends: experimental_vercel })),
    ).toBe(true);
    expect(
      isPlatformDeclaration(experimental_definePlatform({ sessions: experimental_memory() })),
    ).toBe(true);
    expect(
      isPlatformDeclaration(
        experimental_definePlatform({
          runtime: () => ({ sessions: experimental_store(createMemorySessionStorage()) }),
        }),
      ),
    ).toBe(true);
    expect(
      isPlatformDeclaration(experimental_definePlatform({ sessions: experimental_workflow() })),
    ).toBe(true);
    expect(
      isPlatformDeclaration(
        experimental_definePlatform({
          sessions: experimental_engine({
            start: async () => undefined,
            signal: async () => undefined,
            status: async () => undefined,
            async *readStream() {},
          }),
        }),
      ),
    ).toBe(true);
  });
});
