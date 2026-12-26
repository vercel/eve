import type { SessionStorage } from "#hosts/fenced/storage.js";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`verifySessionStorage failed: ${message}`);
  }
}

/**
 * Framework-agnostic conformance suite verifying that a custom {@link SessionStorage}
 * implementation satisfies eve's KV+CAS contract: `get`, insert-if-absent `cas(key, null, value)`,
 * version mismatch rejection, strictly new version strings on update, single-winner concurrent
 * CAS races, literal `list(prefix)` filtering, `delete`, and optional `deletePrefix` and `casMany`.
 */
export async function verifySessionStorage(
  createStorage: () => Promise<SessionStorage> | SessionStorage,
): Promise<void> {
  const storage = await createStorage();
  const runId = `verify_${crypto.randomUUID()}`;
  const key = `${runId}:doc`;
  const batchKey = `${runId}:batch`;
  const raceInsertKey = `${runId}:race-insert`;
  const raceUpdateKey = `${runId}:race-update`;
  const prefix = `${runId}:a_1:`;
  const siblingKey = `${runId}:aX1:sibling`;
  const p1 = `${prefix}alpha`;
  const p2 = `${prefix}beta`;

  try {
    assert((await storage.get(key)) === undefined, "get() on a missing key must return undefined.");

    const inserted = await storage.cas(key, null, "v1");
    assert(inserted.ok === true, "cas(key, null, value) must succeed when the key is absent.");
    assert(
      typeof inserted.version === "string" && inserted.version.length > 0,
      "cas() must return a non-empty version string on success.",
    );

    const dupInsert = await storage.cas(key, null, "v1-dup");
    assert(dupInsert.ok === false, "cas(key, null, value) must fail when the key already exists.");

    const fetched1 = await storage.get(key);
    assert(
      fetched1 !== undefined && fetched1.value === "v1" && fetched1.version === inserted.version,
      "get() must return the value and version written by cas().",
    );

    const badVersion = await storage.cas(key, `${inserted.version}-wrong`, "v-bad");
    assert(badVersion.ok === false, "cas() must reject a mismatched expectedVersion.");
    const afterBad = await storage.get(key);
    assert(
      afterBad?.value === "v1" && afterBad.version === inserted.version,
      "a rejected cas() must not mutate the stored value or version.",
    );

    const updated = await storage.cas(key, inserted.version, "v2");
    assert(updated.ok === true, "cas() with the current version must succeed.");
    assert(
      typeof updated.version === "string" &&
        updated.version.length > 0 &&
        updated.version !== inserted.version,
      "cas() must return a strictly new version string on each successful write.",
    );
    const fetched2 = await storage.get(key);
    assert(
      fetched2 !== undefined && fetched2.value === "v2" && fetched2.version === updated.version,
      "get() must reflect the updated value and new version after cas().",
    );

    const staleRetry = await storage.cas(key, inserted.version, "v-stale");
    assert(staleRetry.ok === false, "cas() must reject the superseded version after an update.");

    if (typeof storage.casMany === "function") {
      assert((await storage.casMany([])).length === 0, "casMany([]) must return no results.");
      const results = await storage.casMany([
        { key: batchKey, expectedVersion: null, value: "batch-inserted" },
        { key, expectedVersion: inserted.version, value: "batch-stale" },
        { key, expectedVersion: updated.version, value: "batch-updated" },
        { key: batchKey, expectedVersion: null, value: "batch-duplicate" },
      ]);
      const [batchInsert, stale, batchUpdate, duplicate] = results;
      assert(
        results.length === 4 &&
          batchInsert?.ok === true &&
          stale?.ok === false &&
          batchUpdate?.ok === true &&
          duplicate?.ok === false,
        "casMany() must evaluate comparisons independently and return one result per operation in input order.",
      );
      const batchEntry = await storage.get(batchKey);
      const updatedEntry = await storage.get(key);
      assert(
        batchEntry?.value === "batch-inserted" &&
          batchEntry.version === batchInsert.version &&
          typeof batchInsert.version === "string" &&
          batchInsert.version.length > 0,
        "casMany() must commit the insert before the failed comparison and apply duplicate keys in input order.",
      );
      assert(
        updatedEntry?.value === "batch-updated" &&
          updatedEntry.version === batchUpdate.version &&
          typeof batchUpdate.version === "string" &&
          batchUpdate.version.length > 0 &&
          batchUpdate.version !== updated.version,
        "casMany() must commit the update after the failed comparison with a new version.",
      );
    }

    const insertRace = await Promise.all(
      Array.from({ length: 8 }, (_, idx) => storage.cas(raceInsertKey, null, `winner-${idx}`)),
    );
    const insertWinners = insertRace.filter((r) => r.ok);
    assert(
      insertWinners.length === 1,
      `concurrent cas(key, null, value) must have exactly 1 winner (got ${insertWinners.length}).`,
    );

    const seedUpdate = await storage.cas(raceUpdateKey, null, "seed");
    assert(seedUpdate.ok === true, "failed to seed concurrent update test key.");
    const updateRace = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        storage.cas(raceUpdateKey, seedUpdate.version, `upd-${idx}`),
      ),
    );
    const updateWinners = updateRace.filter((r) => r.ok);
    assert(
      updateWinners.length === 1,
      `concurrent cas(key, version, value) must have exactly 1 winner (got ${updateWinners.length}).`,
    );

    assert((await storage.cas(p1, null, "1")).ok === true, "failed to seed prefix key 1.");
    assert((await storage.cas(p2, null, "2")).ok === true, "failed to seed prefix key 2.");
    assert((await storage.cas(siblingKey, null, "3")).ok === true, "failed to seed sibling key.");

    const listed = [...(await storage.list(prefix))].sort();
    assert(
      listed.length === 2 && listed[0] === p1 && listed[1] === p2,
      `list(${JSON.stringify(prefix)}) must return exact prefix matches only (got ${JSON.stringify(listed)}).`,
    );

    await storage.delete(key);
    assert((await storage.get(key)) === undefined, "delete() must remove the key.");
    const reinserted = await storage.cas(key, null, "v3");
    assert(
      reinserted.ok === true,
      "cas(key, null, value) must succeed after delete() removes the key.",
    );

    if (typeof storage.deletePrefix === "function") {
      await storage.deletePrefix(prefix);
      const afterPrefixDelete = await storage.list(prefix);
      assert(
        afterPrefixDelete.length === 0,
        "deletePrefix() must remove all keys matching the prefix.",
      );
      const siblingAfter = await storage.get(siblingKey);
      assert(
        siblingAfter?.value === "3",
        "deletePrefix() must not delete keys outside the requested prefix.",
      );
    }
  } finally {
    await storage.delete(key).catch(() => undefined);
    await storage.delete(batchKey).catch(() => undefined);
    await storage.delete(raceInsertKey).catch(() => undefined);
    await storage.delete(raceUpdateKey).catch(() => undefined);
    await storage.delete(p1).catch(() => undefined);
    await storage.delete(p2).catch(() => undefined);
    await storage.delete(siblingKey).catch(() => undefined);
    await storage.close?.();
  }
}
