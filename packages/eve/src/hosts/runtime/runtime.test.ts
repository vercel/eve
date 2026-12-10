import { describe, expect, it } from "vitest";

import {
  createIndexedDbStorage,
  type IndexedDbFactory,
  type IndexedDbOpenRequest,
  type IndexedDbRequest,
  type IndexedDbTransaction,
} from "#hosts/runtime/indexeddb-storage.js";

function createFakeIdbFactory(): IndexedDbFactory {
  const databases = new Map<string, Map<string, unknown>>();
  return {
    open(name: string) {
      const req: IndexedDbOpenRequest = {
        error: null,
        onerror: null,
        onsuccess: null,
        onupgradeneeded: null,
        result: undefined as never,
      };
      queueMicrotask(() => {
        let rows = databases.get(name);
        const created = rows === undefined;
        if (rows === undefined) {
          rows = new Map();
          databases.set(name, rows);
        }
        const db = {
          close() {},
          createObjectStore() {
            return {};
          },
          objectStoreNames: {
            contains: () => !created,
          },
          transaction(): IndexedDbTransaction {
            const tx: IndexedDbTransaction = {
              objectStore() {
                return {
                  delete(key: string) {
                    const r: IndexedDbRequest = {
                      error: null,
                      onerror: null,
                      onsuccess: null,
                      result: undefined,
                    };
                    rows!.delete(key);
                    queueMicrotask(() => r.onsuccess?.(undefined));
                    return r;
                  },
                  get(key: string) {
                    const r: IndexedDbRequest = {
                      error: null,
                      onerror: null,
                      onsuccess: null,
                      result: undefined,
                    };
                    queueMicrotask(() => {
                      Object.defineProperty(r, "result", { value: rows!.get(key) });
                      r.onsuccess?.(undefined);
                      queueMicrotask(() => tx.oncomplete?.(undefined));
                    });
                    return r;
                  },
                  getAllKeys() {
                    const r: IndexedDbRequest<readonly unknown[]> = {
                      error: null,
                      onerror: null,
                      onsuccess: null,
                      result: [],
                    };
                    queueMicrotask(() => {
                      Object.defineProperty(r, "result", { value: [...rows!.keys()] });
                      r.onsuccess?.(undefined);
                      queueMicrotask(() => tx.oncomplete?.(undefined));
                    });
                    return r;
                  },
                  put(row: unknown) {
                    const r: IndexedDbRequest = {
                      error: null,
                      onerror: null,
                      onsuccess: null,
                      result: undefined,
                    };
                    rows!.set((row as { readonly key: string }).key, row);
                    queueMicrotask(() => r.onsuccess?.(undefined));
                    return r;
                  },
                };
              },
              onabort: null,
              oncomplete: null,
              onerror: null,
            };
            return tx;
          },
        };
        Object.defineProperty(req, "result", { value: db });
        if (created) req.onupgradeneeded?.(undefined);
        req.onsuccess?.(undefined);
      });
      return req;
    },
  };
}

describe("createIndexedDbStorage", () => {
  it("persists CAS records in createIndexedDbStorage", async () => {
    const idb = createFakeIdbFactory();
    const storage = createIndexedDbStorage("eve-unit-test", idb);
    expect(await storage.cas("session:s1", null, '{"v":1}')).toEqual({ ok: true, version: "1" });
    expect(await storage.cas("session:s1", null, '{"v":2}')).toEqual({ ok: false });
    expect(await storage.cas("session:s1", "1", '{"v":2}')).toEqual({ ok: true, version: "2" });
    expect(await storage.cas("session:s1", "1", '{"v":3}')).toEqual({ ok: false });
    expect(await storage.get("session:s1")).toEqual({ value: '{"v":2}', version: "2" });
    expect(await storage.list("session:")).toEqual(["session:s1"]);
    storage.close?.();
  });
});
