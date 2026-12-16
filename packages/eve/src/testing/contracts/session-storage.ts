import { describe, expect, it } from "vitest";

import type { SessionStorage } from "#hosts/fenced/storage.js";

export interface StorageContractTarget {
  readonly name: string;
  create(): Promise<{
    readonly storage: SessionStorage;
    reopen?(): Promise<SessionStorage>;
    cleanup?(): Promise<void> | void;
  }>;
}

export function describeSessionStorageContract(target: StorageContractTarget): void {
  describe(`${target.name} SessionStorage contract`, () => {
    it("enforces create-only CAS, monotonic versions, and stale-version rejection", async () => {
      const handle = await target.create();
      let storage = handle.storage;
      try {
        await expect(storage.get("k1")).resolves.toBeUndefined();

        const created = await storage.cas("k1", null, "v1");
        expect(created.ok).toBe(true);
        if (!created.ok) return;

        await expect(storage.cas("k1", null, "v1-dup")).resolves.toEqual({ ok: false });
        await expect(storage.get("k1")).resolves.toEqual({ value: "v1", version: created.version });

        const updated = await storage.cas("k1", created.version, "v2");
        expect(updated.ok).toBe(true);
        if (!updated.ok) return;
        expect(updated.version).not.toBe(created.version);

        await expect(storage.cas("k1", created.version, "v3-stale")).resolves.toEqual({
          ok: false,
        });
        await expect(storage.get("k1")).resolves.toEqual({ value: "v2", version: updated.version });

        await storage.delete("k1");
        await expect(storage.get("k1")).resolves.toBeUndefined();
        await expect(storage.cas("k1", updated.version, "v3-deleted")).resolves.toEqual({
          ok: false,
        });

        const recreated = await storage.cas("k1", null, "v3");
        expect(recreated.ok).toBe(true);
      } finally {
        storage.close?.();
        await handle.cleanup?.();
      }
    });

    it("admits exactly one winner per round under concurrent CAS contention", async () => {
      const handle = await target.create();
      const { storage } = handle;
      try {
        const creates = await Promise.all(
          Array.from({ length: 16 }, (_, index) => storage.cas("hot", null, `init-${index}`)),
        );
        const createWinners = creates.filter((result) => result.ok);
        expect(createWinners).toHaveLength(1);

        let currentVersion = createWinners[0]!.version;
        for (let round = 0; round < 5; round += 1) {
          const attempts = await Promise.all(
            Array.from({ length: 12 }, (_, worker) =>
              storage.cas("hot", currentVersion, `r${round}-w${worker}`),
            ),
          );
          const winners = attempts.filter((result) => result.ok);
          expect(winners).toHaveLength(1);
          currentVersion = winners[0]!.version;
          const stored = await storage.get("hot");
          expect(stored?.version).toBe(currentVersion);
        }
      } finally {
        storage.close?.();
        await handle.cleanup?.();
      }
    });

    it("handles empty values, missing deletes, and large UTF-8 payloads intact", async () => {
      const handle = await target.create();
      const { storage } = handle;
      try {
        await expect(storage.delete("never-existed")).resolves.toBeUndefined();
        const empty = await storage.cas("empty", null, "");
        expect(empty.ok).toBe(true);
        await expect(storage.get("empty")).resolves.toMatchObject({ value: "" });

        const payload = `${"αβγ🚀".repeat(32_768)}|end`;
        const large = await storage.cas("large", null, payload);
        expect(large.ok).toBe(true);
        await expect(storage.get("large")).resolves.toMatchObject({ value: payload });
      } finally {
        storage.close?.();
        await handle.cleanup?.();
      }
    });

    it.each([
      ["literal", "Session:%_\\/", ["Session:xx/row", "session:%_\\/row"]],
      ["below the surrogate range", "S\uD7FF", ["S\uE000row"]],
      ["ending in the highest scalar", "S\u{10FFFF}", ["Trow"]],
      ["made of the highest scalar", "\u{10FFFF}\u{10FFFF}", ["\u{10FFFF}row"]],
    ] as const)(
      "lists and deletes only keys with a %s prefix",
      async (_case, prefix, otherKeys) => {
        const handle = await target.create();
        const { storage } = handle;
        try {
          for (const key of [prefix, `${prefix}row`, ...otherKeys]) {
            await storage.cas(key, null, "data");
          }
          expect((await storage.list(prefix)).toSorted()).toEqual([prefix, `${prefix}row`]);

          if (storage.deletePrefix !== undefined) {
            await storage.deletePrefix(prefix);
            expect((await storage.list("")).toSorted()).toEqual(otherKeys);
          }
        } finally {
          storage.close?.();
          await handle.cleanup?.();
        }
      },
    );

    it("deletes all keys for an empty prefix", async () => {
      const handle = await target.create();
      const { storage } = handle;
      try {
        await storage.cas("Alice", null, "data");
        await storage.cas("Bob", null, "data");
        await storage.deletePrefix?.("");
        if (storage.deletePrefix !== undefined) {
          await expect(storage.list("")).resolves.toEqual([]);
        }
      } finally {
        storage.close?.();
        await handle.cleanup?.();
      }
    });

    it("preserves values and CAS versions across close and reopen when durable", async () => {
      const handle = await target.create();
      let storage = handle.storage;
      try {
        if (handle.reopen === undefined) return;
        const first = await storage.cas("durable:1", null, "payload-1");
        expect(first.ok).toBe(true);
        if (!first.ok) return;
        await storage.cas("durable:2", null, "payload-2");

        storage.close?.();
        storage = await handle.reopen();

        await expect(storage.get("durable:1")).resolves.toEqual({
          value: "payload-1",
          version: first.version,
        });
        await expect(storage.cas("durable:1", null, "overwrite")).resolves.toEqual({ ok: false });
        const next = await storage.cas("durable:1", first.version, "payload-1b");
        expect(next.ok).toBe(true);
        expect((await storage.list("durable:")).toSorted()).toEqual(["durable:1", "durable:2"]);
      } finally {
        storage.close?.();
        await handle.cleanup?.();
      }
    });
  });
}
