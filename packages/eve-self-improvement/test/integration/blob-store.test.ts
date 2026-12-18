import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { BlobPreconditionFailedError } from "@vercel/blob";
import { BlobStore, blobObjects, type BlobObjects } from "../../extension/lib/blob-store.js";
import { storageBackend } from "../../extension/lib/store.js";
import { digest } from "../../extension/lib/config.js";
import { config, experiment, observation } from "./fixtures.js";

const DAY = 86400000,
  epoch = Date.UTC(2026, 10, 15, 12);
class Objects implements BlobObjects {
  values = new Map<string, { text: string; etag: string }>();
  reads = 0;
  version = 0;
  failBefore?: string;
  loseResponse?: string;
  async read(path: string) {
    this.reads++;
    const value = this.values.get(path);
    return value ? { ...value } : null;
  }
  async write(path: string, text: string, etag: string | null) {
    if (this.failBefore && path.includes(this.failBefore)) {
      this.failBefore = undefined;
      throw new Error("Fixture write interrupted");
    }
    if ((this.values.get(path)?.etag ?? null) !== etag) return false;
    this.values.set(path, { text, etag: String(++this.version) });
    if (this.loseResponse && path.includes(this.loseResponse)) {
      this.loseResponse = undefined;
      throw new Error("Fixture lost committed response");
    }
    return true;
  }
  async remove(path: string, etag: string) {
    if (this.values.get(path)?.etag !== etag) return false;
    return this.values.delete(path);
  }
  async list(prefix: string, cursor?: string) {
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(prefix) && (!cursor || key > cursor))
      .sort();
    const page = keys.slice(0, 37);
    return {
      objects: page.map((path) => ({ path, etag: this.values.get(path)!.etag })),
      cursor: keys.length > page.length ? page.at(-1) : undefined,
    };
  }
}
function fixture() {
  const objects = new Objects();
  let now = epoch;
  const db = new BlobStore(objects, "fixture", 7, 90, () => now);
  return {
    objects,
    db,
    time(value: number) {
      now = value;
    },
  };
}
function recoveryWrite(revision: string, expected: string | null, key = recoveryKey()) {
  return {
    key,
    expected,
    value: {
      revision,
      head: "a".repeat(40),
      heads: ["a".repeat(40)],
      seal: digest(["seal", revision]),
      count: revision.length,
    },
  };
}
function recoveryKey(seed = "shared") {
  return `recovery:${digest(["recovery", seed])}`;
}

test("Postgres requires explicit configuration; host environment cannot switch the default ledger", () => {
  const names = [
    "DATABASE_URL",
    "POSTGRES_URL",
    "EVE_EVOLUTION_DATABASE_URL",
    "EVE_SELF_IMPROVEMENT_DATABASE_URL",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = "postgresql://fixture";
    assert.equal(storageBackend(config()), "blob");
    assert.equal(storageBackend(config({ databaseUrl: () => "postgresql://fixture" })), "postgres");
    assert.equal(storageBackend(config({ database: "postgres" })), "postgres");
    assert.equal(storageBackend(config({ database: "vercel-postgres" })), "vercel-postgres");
    assert.equal(
      storageBackend(config({ database: "blob", databaseUrl: () => "postgresql://fixture" })),
      "blob",
    );
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});
test("Blob claims, recovery and fencing remain atomic across independent workers", async () => {
  const { db, objects, time } = fixture();
  const claims = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      new BlobStore(objects, db.scope, 7, 90, db.now).acquire(`runner-${i}`, 1000),
    ),
  );
  assert.equal(claims.filter(Boolean).length, 1);
  const first = claims.find(Boolean)!;
  await db.save(first.lease, experiment());
  time(epoch + 1001);
  const next = (await db.acquire("resumed"))!;
  assert.ok(next.lease.fence > first.lease.fence);
  assert.equal(next.experiment?.id, "fixture");
  await assert.rejects(db.save(first.lease, experiment()), /lease/);
  await assert.rejects(db.renew(first.lease), /lease/);
  await assert.rejects(db.bindSession(first.lease, "coordinatorSession", "stale"), /lease/);
  await db.release(first.lease);
  assert.equal((await db.active())!.lease.owner, "resumed");
  await db.release(next.lease);
  assert.equal((await db.active())!.lease.owner, null);
  assert.ok((await db.acquire("third"))!.lease.fence > next.lease.fence);
});
test("Blob saves active state and history together and reconciles a lost commit response", async () => {
  const { db, objects } = fixture();
  objects.loseResponse = "control.json";
  const claim = (await db.acquire("root"))!;
  assert.ok(claim);
  objects.failBefore = "control.json";
  await assert.rejects(db.save(claim.lease, experiment()), /interrupted/);
  assert.equal(await db.active(), null);
  assert.equal(await db.get("experiment:fixture"), null);
  objects.loseResponse = "control.json";
  await db.save(claim.lease, { ...experiment(), status: "rejected" });
  assert.equal((await db.active())!.experiment!.status, "rejected");
  assert.equal((await db.get<{ status: string }>("experiment:fixture"))!.status, "rejected");
  await db.save(claim.lease, null);
  assert.equal(await db.get("active"), null);
  assert.equal((await db.get<{ status: string }>("experiment:fixture"))!.status, "rejected");
});
test("Blob recovery pointers are fenced, reserved and scoped without side effects on rejection", async () => {
  const { db, objects, time } = fixture();
  const other = new BlobStore(objects, "other", 7, 90, db.now);
  const key = recoveryKey();
  const initial = recoveryWrite("rev-1", null, key);
  const claim = (await db.acquire("root", 1000))!;
  await db.save(claim.lease, experiment(), initial);
  assert.deepEqual(await db.get(key), initial.value);
  await assert.rejects(db.put(key, { revision: "unfenced" }), /fenced save/);
  const beforeActive = structuredClone((await db.active())!.experiment);
  const beforeHistory = structuredClone((await db.get("experiment:fixture"))!);
  await assert.rejects(
    db.save(
      claim.lease,
      { ...experiment(), status: "review" },
      recoveryWrite("rev-2", "wrong", key),
    ),
    /recovery pointer changed/,
  );
  assert.deepEqual((await db.active())!.experiment, beforeActive);
  assert.deepEqual(await db.get("experiment:fixture"), beforeHistory);
  assert.deepEqual(await db.get(key), initial.value);
  time(epoch + 1001);
  await db.acquire("resumed");
  await assert.rejects(
    db.save(
      claim.lease,
      { ...experiment(), status: "review" },
      recoveryWrite("rev-2", "rev-1", key),
    ),
    /lease/,
  );
  assert.deepEqual((await db.active())!.experiment, beforeActive);
  assert.deepEqual(await db.get("experiment:fixture"), beforeHistory);
  assert.deepEqual(await db.get(key), initial.value);
  const otherClaim = (await other.acquire("other-root"))!;
  await other.save(
    otherClaim.lease,
    { ...experiment(), status: "review" },
    recoveryWrite("other-rev", null, key),
  );
  assert.equal((await db.get<{ revision: string }>(key))!.revision, "rev-1");
  assert.equal((await other.get<{ revision: string }>(key))!.revision, "other-rev");
  time(epoch + 90 * DAY);
  assert.equal(await db.get(key), null);
  const renewed = (await db.acquire("renewed"))!;
  await assert.rejects(
    db.save(renewed.lease, experiment(), recoveryWrite("rev-2", "rev-1", key)),
    /recovery pointer changed/,
  );
  const fresh = recoveryWrite("fresh", null, key);
  await db.save(renewed.lease, experiment(), fresh);
  assert.deepEqual(await db.get(key), fresh.value);
});

test("same-revision Blob recovery races have exactly one winner", async () => {
  const { db, objects } = fixture();
  const key = recoveryKey("race");
  const claim = (await db.acquire("root"))!;
  await db.save(claim.lease, experiment(), recoveryWrite("rev-1", null, key));
  const write = objects.write.bind(objects);
  let waiting = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  objects.write = async (path, text, etag) => {
    if (path.endsWith("control.json") && waiting < 2) {
      waiting++;
      if (waiting === 2) release();
      await gate;
    }
    return write(path, text, etag);
  };
  const review = { ...experiment(), status: "review" as const, updatedAt: 2 };
  const rejected = {
    ...experiment(),
    status: "rejected" as const,
    updatedAt: 3,
    reason: "same-revision race",
  };
  const results = await Promise.allSettled([
    db.save(claim.lease, review, recoveryWrite("rev-2a", "rev-1", key)),
    new BlobStore(objects, db.scope, 7, 90, db.now).save(
      claim.lease,
      rejected,
      recoveryWrite("rev-2b", "rev-1", key),
    ),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  const loser = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
  assert.match(String(loser.reason), /recovery pointer changed/);
  const savedRecovery = (await db.get<{ revision: string }>(key))!;
  const active = (await db.active())!.experiment!;
  const history = (await db.get<{ status: string }>("experiment:fixture"))!;
  if (savedRecovery.revision === "rev-2a") {
    assert.equal(active.status, "review");
    assert.equal(history.status, "review");
    return;
  }
  assert.equal(savedRecovery.revision, "rev-2b");
  assert.equal(active.status, "rejected");
  assert.equal(history.status, "rejected");
});

test("a provider retry returning conflict after a committed claim still returns its real lease", async () => {
  const { db, objects } = fixture();
  const write = objects.write.bind(objects);
  let uncertain = true;
  objects.write = async (...args) => {
    const saved = await write(...args);
    if (saved && uncertain) {
      uncertain = false;
      return false;
    }
    return saved;
  };
  const claim = await db.acquire("same-operation");
  assert.ok(claim);
  assert.equal(claim.lease.fence, 1);
  await db.save(claim.lease, experiment());
});

test("parallel Blob session bindings have one owner and accept idempotent retries", async () => {
  const { db } = fixture(),
    claim = (await db.acquire("root"))!;
  await db.save(claim.lease, experiment());
  const bindings = await Promise.allSettled([
    db.bindSession(claim.lease, "coordinatorSession", "one"),
    db.bindSession(claim.lease, "coordinatorSession", "two"),
  ]);
  assert.equal(bindings.filter((result) => result.status === "fulfilled").length, 1);
  const coordinator = (await db.active())!.experiment!.coordinatorSession!;
  await db.bindSession(claim.lease, "coordinatorSession", coordinator);
  await db.bindSession(claim.lease, "writerSession", "writer");
  await assert.rejects(db.bindSession(claim.lease, "writerSession", "intruder"), /already owns/);
});
test("Blob retention physically removes expired history and preserves the recovery fence", async () => {
  const { db, time } = fixture(),
    claim = (await db.acquire("root"))!;
  await db.save(claim.lease, experiment());
  await db.put("expired", { private: "synthetic" }, -1);
  assert.equal(await db.get("expired"), null);
  assert.equal(await db.hasRecord("expired"), true);
  assert.equal(await db.purge(), 1);
  assert.equal(await db.hasRecord("expired"), false);
  time(epoch + 91 * DAY);
  await db.purge();
  assert.equal(await db.hasRecord("experiment:fixture"), false);
  assert.equal((await db.active())!.experiment!.id, "fixture");
  assert.ok((await db.acquire("recovery"))!.lease.fence > claim.lease.fence);
});
test("Blob namespaces isolate evidence, history and leases; list prefixes remain literal", async () => {
  const { db, objects } = fixture(),
    other = new BlobStore(objects, "other", 7, 90, db.now);
  await Promise.all([
    db.put("experiment:plain", { id: 1, updatedAt: 2 }),
    db.put("experiment:foo_%", { id: 2, updatedAt: 3 }),
  ]);
  assert.deepEqual(await db.list("experiment:foo_%"), [{ id: 2, updatedAt: 3 }]);
  assert.deepEqual(await db.list("experiment:", 1), [{ id: 2, updatedAt: 3 }]);
  const readsBefore = objects.reads;
  await db.observe(observation(1, { at: epoch }));
  assert.equal(objects.reads, readsBefore, "New observation writes must not pre-read Blob");
  assert.deepEqual(await other.observations(0, epoch + 1), { values: [], complete: true });
  assert.deepEqual(await other.list("experiment:"), []);
  assert.ok(await db.acquire("one"));
  assert.ok(await other.acquire("two"));
  await other.purge();
  assert.equal((await db.observations(0, epoch + 1)).values.length, 1);
});
test("Blob retries preserve the first observation and original expiry across config changes", async () => {
  const { db, objects, time } = fixture(),
    original = observation(1, { at: epoch });
  await Promise.all([db.observe(original), db.observe(original)]);
  const before = [...objects.values].filter(([path]) => path.includes("/observations/"));
  const longerRetention = new BlobStore(objects, db.scope, 90, 90, db.now);
  time(epoch + DAY);
  await longerRetention.observe({ ...original, at: epoch + DAY, outcome: "changed retry" });
  assert.deepEqual(
    [...objects.values].filter(([path]) => path.includes("/observations/")),
    before,
  );
  assert.deepEqual((await longerRetention.observations(0, epoch + 2 * DAY)).values, [original]);
  time(epoch + 8 * DAY);
  assert.deepEqual(await longerRetention.observations(0, epoch + 9 * DAY), {
    values: [],
    complete: true,
  });
  assert.equal(await longerRetention.purge(), 1);
  assert.equal(objects.values.size, 0, "Both body and time index must be physically deleted");
  await db.observe(original);
  assert.equal(objects.values.size, 0, "Old replays cannot renew retention after deletion");
});
test("failed Blob body writes leave no marker and interrupted indexing is repaired by retry", async () => {
  const { db, objects } = fixture(),
    sample = observation(1, { at: epoch });
  objects.failBefore = "/observations/";
  await assert.rejects(db.observe(sample), /interrupted/);
  assert.equal(objects.values.size, 0);
  assert.deepEqual(await db.observations(0, epoch + 1), { values: [], complete: true });
  objects.failBefore = "/index/";
  await assert.rejects(db.observe(sample), /interrupted/);
  assert.equal(
    [...objects.values.keys()].filter((path) => path.includes("/observations/")).length,
    1,
  );
  assert.deepEqual(await db.observations(0, epoch + 1), { values: [], complete: true });
  await db.observe({ ...sample, outcome: "changed retry" });
  assert.deepEqual(await db.observations(0, epoch + 1), { values: [sample], complete: true });
});
test("Blob purge skips unknown index files and removes orphan markers while preserving canonical evidence", async () => {
  const { db, objects } = fixture();
  await db.observe(observation(1, { at: epoch }));
  await db.observe(observation(2, { at: epoch }));
  const body = `${db.prefix}observations/${digest(["batch", observation(2).id])}.json`;
  objects.values.delete(body);
  assert.equal((await db.observations(0, epoch + 1)).complete, false);
  const unknown = `${db.prefix}index/unknown.json`;
  objects.values.set(unknown, { text: "{}", etag: String(++objects.version) });
  await db.purge();
  assert.equal(
    objects.values.has(unknown),
    true,
    "Unknown files are not deleted by evidence cleanup",
  );
  assert.deepEqual(await db.observations(0, epoch + 1), {
    values: [observation(1, { at: epoch })],
    complete: true,
  });
  const indexes = [...objects.values.keys()].filter(
    (path) => path.includes("/index/") && path !== unknown,
  );
  assert.equal(indexes.length, 1);
  const alias = indexes[0].replace(`${epoch}_`, `${epoch - 1}_`);
  objects.values.set(alias, { text: "{}", etag: String(++objects.version) });
  assert.equal((await db.observations(0, epoch + 1)).complete, false);
  await db.purge();
  assert.equal(objects.values.has(alias), false);
  assert.deepEqual(await db.observations(0, epoch + 1), {
    values: [observation(1, { at: epoch })],
    complete: true,
  });
});
test("racing duplicate Blob observations repair indexes without inventing a second sample", async () => {
  const { db, objects } = fixture();
  await Promise.all([
    db.observe(observation(1, { at: epoch - 1000 })),
    db.observe(observation(1, { at: epoch })),
  ]);
  assert.equal((await db.observations(0, epoch + 1)).values.length, 1);
  assert.equal((await db.observations(0, epoch + 1)).complete, true);
  assert.equal([...objects.values.keys()].filter((path) => path.includes("/index/")).length, 1);
});
test("Blob purges expired unindexed bodies after interrupted index cleanup", async () => {
  const { db, objects, time } = fixture();
  await db.observe(observation(1, { at: epoch }));
  const marker = [...objects.values.keys()].find((path) => path.includes("/index/"))!;
  objects.values.delete(marker);
  time(epoch + 8 * DAY);
  assert.equal(await db.purge(), 1);
  assert.equal(objects.values.size, 0);
});
test("Blob paginated windows cap real samples and report truncation honestly", async () => {
  const { db, objects } = fixture();
  for (let i = 0; i < 10001; i++) {
    const value = observation(i, { at: epoch - i }),
      expiresAt = epoch + DAY;
    const index = `${db.prefix}index/2026-11-15/${epoch - i}_${expiresAt}_${digest(["batch", value.id])}.json`;
    objects.values.set(index, { text: "{}", etag: String(++objects.version) });
    objects.values.set(`${db.prefix}observations/${digest(["batch", value.id])}.json`, {
      text: JSON.stringify({ values: [value], expiresAt, index }),
      etag: String(++objects.version),
    });
  }
  const result = await db.observations(epoch - 10001, epoch + 1);
  assert.equal(result.values.length, 10000);
  assert.equal(result.complete, false);
  assert.equal(result.values[0]!.at, epoch - 9999);
  assert.equal(result.values.at(-1)!.at, epoch);
  assert.deepEqual(result.reasons, [
    `Turn telemetry read 10000 observations from the newest 10000 of 10001 stored objects; objects before ${new Date(epoch - 9999).toISOString()} were not read`,
  ]);
});
test("Blob adapter uses private origin reads and guarded writes/deletes, without hiding auth failures", async () => {
  const calls: any[] = [];
  let body: string | null = null;
  let fail: Error | null = null;
  const sdk: any = {
    get: async (...args: any[]) => {
      calls.push(["get", ...args]);
      return body === null
        ? null
        : { statusCode: 200, stream: new Response(body).body, blob: { etag: "original" } };
    },
    put: async (...args: any[]) => {
      calls.push(["put", ...args]);
      if (fail) throw fail;
      body = args[1];
      return {};
    },
    del: async (...args: any[]) => {
      calls.push(["del", ...args]);
      if (fail) throw fail;
      body = null;
    },
    list: async () => ({ blobs: [], hasMore: false }),
  };
  const objects = blobObjects(sdk);
  assert.equal(await objects.write("state", "{}", null), true);
  await objects.read("state");
  assert.equal(calls[1][2].useCache, false);
  assert.equal(calls[1][2].access, "private");
  assert.equal(
    calls[1][2].headers["accept-encoding"],
    "identity",
    "Large compressed JSON responses otherwise return weak, unusable ETags",
  );
  assert.equal(calls[0][3].access, "private");
  assert.equal(calls[0][3].addRandomSuffix, false);
  assert.equal(calls[0][3].allowOverwrite, false);
  await objects.write("state", '{"revision":2}', "original");
  assert.equal(calls.at(-1)[3].ifMatch, "original");
  assert.equal(calls.at(-1)[3].allowOverwrite, true);
  await objects.remove("state", "original");
  assert.equal(calls.at(-1)[2].ifMatch, "original");
  fail = new BlobPreconditionFailedError();
  assert.equal(await objects.write("state", "{}", "stale"), false);
  fail = new Error("Fixture auth rejected");
  await assert.rejects(objects.write("state", "{}", null), /auth rejected/);
  await assert.rejects(objects.write("state", "{}", "original"), /auth rejected/);
});

test("unexpected weak Blob validators fail closed instead of bypassing fencing", async () => {
  const sdk: any = {
    get: async () => ({
      statusCode: 200,
      stream: new Response("{}").body,
      blob: { etag: 'W/"weak"' },
    }),
  };
  await assert.rejects(blobObjects(sdk).read("control"), /strong origin ETag/);
});

test("Blob purge skips reading healthy live observations and deletes expired ones from index paths", async () => {
  const { db, objects, time } = fixture();
  for (let i = 0; i < 2; i++) await db.observe(observation(i, { at: epoch }));
  time(epoch + 5 * DAY);
  for (let i = 2; i < 12; i++) await db.observe(observation(i, { at: epoch + 5 * DAY }));
  time(epoch + 8 * DAY);

  const readsBefore = objects.reads;
  const removed = await db.purge();
  assert.equal(removed, 2);
  assert.equal(
    objects.reads - readsBefore,
    1,
    "Purge should only read control.json when all observations are indexed",
  );
  const remaining = await db.observations(0, epoch + 9 * DAY);
  assert.equal(remaining.complete, true);
  assert.equal(remaining.values.length, 10);
});

test("Blob purge tolerates individual read and delete failures without aborting cleanup", async () => {
  const { db, objects, time } = fixture();
  await db.put("expired", { probe: true }, -1);
  await db.observe(observation(1, { at: epoch }));
  await db.observe(observation(2, { at: epoch }));
  await db.observe(observation(3, { at: epoch }));
  const obs1Path = `${db.prefix}observations/${digest(["batch", observation(1).id])}.json`;
  const obs3Path = `${db.prefix}observations/${digest(["batch", observation(3).id])}.json`;
  const obs3Marker = [...objects.values.keys()].find(
    (path) =>
      path.includes("/index/") && path.endsWith(`_${digest(["batch", observation(3).id])}.json`),
  )!;
  objects.values.delete(obs3Marker);
  time(epoch + 8 * DAY);

  const originalRead = objects.read.bind(objects);
  const originalRemove = objects.remove.bind(objects);
  let injectFailures = true;
  objects.read = async (path: string) => {
    if (injectFailures && path === obs3Path) throw new Error("Transient GET abort");
    return originalRead(path);
  };
  objects.remove = async (path: string, etag: string) => {
    if (injectFailures && path === obs1Path) throw new Error("Transient DELETE error");
    return originalRemove(path, etag);
  };

  const firstRemoved = await db.purge();
  assert.equal(firstRemoved, 2, "control record and non-failing expired observation still purge");
  assert.equal(await db.hasRecord("expired"), false);
  assert.equal(objects.values.has(obs1Path), true);
  assert.equal(objects.values.has(obs3Path), true);

  injectFailures = false;
  const retryRemoved = await db.purge();
  assert.equal(retryRemoved, 2, "next purge cleans up items skipped after transient failures");
  assert.equal(
    [...objects.values.keys()].filter((path) => path.includes("/observations/")).length,
    0,
  );
});

test("Blob purge with recordsOnly cleans control records without listing observations", async () => {
  const { db, objects } = fixture();
  await db.observe(observation(1, { at: epoch }));
  await db.put("doctor:probe", { probe: true }, -1);

  let lists = 0;
  const originalList = objects.list.bind(objects);
  objects.list = async (...args) => {
    lists++;
    return originalList(...args);
  };

  assert.equal(await db.purge({ recordsOnly: true }), 1);
  assert.equal(lists, 0);
  assert.equal(await db.hasRecord("doctor:probe"), false);
  assert.equal((await db.observations(0, epoch + 1)).values.length, 1);
});

test("Blob observations retries transient GET failures and degrades cleanly on persistent failures", async () => {
  const { db, objects } = fixture();
  await db.observe(observation(1, { at: epoch }));
  await db.observe(observation(2, { at: epoch }));
  await db.observe(observation(3, { at: epoch }));
  const obs2Path = `${db.prefix}observations/${digest(["batch", observation(2).id])}.json`;
  const obs3Path = `${db.prefix}observations/${digest(["batch", observation(3).id])}.json`;

  const originalRead = objects.read.bind(objects);
  let transientFailures = 1;
  objects.read = async (path: string) => {
    if (path === obs2Path && transientFailures > 0) {
      transientFailures--;
      throw new Error("Transient GET abort");
    }
    return originalRead(path);
  };

  const recovered = await db.observations(0, epoch + 1);
  assert.equal(recovered.complete, true);
  assert.equal(recovered.values.length, 3);

  class BlobServiceRateLimited extends Error {}
  objects.read = async (path: string) => {
    if (path === obs2Path) throw new BlobServiceRateLimited("Persistent GET failure");
    return originalRead(path);
  };
  objects.values.set(obs3Path, { text: "{not-json", etag: String(++objects.version) });

  const warn = mock.method(console, "warn", () => {});
  const degraded = await db.observations(0, epoch + 1);
  warn.mock.restore();
  assert.equal(degraded.complete, false);
  assert.deepEqual(degraded.values, [observation(1, { at: epoch })]);
  assert.deepEqual(degraded.reasons, [
    "Turn telemetry could not read 2 of 3 stored objects: 1× BlobServiceRateLimited, 1× unmatched body",
  ]);
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(!JSON.stringify(warn.mock.calls[0]!.arguments).includes("Persistent GET failure"));
});
test("the Blob ledger creates one pseudonymization key on first use and keeps it", async () => {
  const { objects, db } = fixture();
  const [first, second] = await Promise.all([db.secret(), db.secret()]);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(second, first);
  assert.equal(await db.secret(), first);
  assert.equal([...objects.values.keys()].filter((path) => path.endsWith("secret.json")).length, 1);
  await db.purge();
  assert.equal(await db.secret(), first);
  objects.values.set(`${db.prefix}secret.json`, { text: '{"version":2}', etag: "corrupt" });
  await assert.rejects(db.secret(), /corrupt self-improvement pseudonymization key/);
});

test("Blob batches a flush into one object and one marker per hour", async () => {
  const { db, objects } = fixture();
  const hour = 3600000;
  const values = [
    observation(1, { at: epoch }),
    observation(2, { at: epoch + 1000 }),
    observation(3, { at: epoch + hour }),
  ];
  await db.observeMany(values);
  const bodies = [...objects.values.keys()].filter((path) => path.includes("/observations/"));
  const markers = [...objects.values.keys()].filter((path) => path.includes("/index/"));
  assert.equal(bodies.length, 2);
  assert.equal(markers.length, 2);
  await db.observeMany(values);
  assert.equal(objects.values.size, 4, "a retried flush rewrites nothing");
  await db.observe(observation(4, { at: epoch + 2000 }));
  const result = await db.observations(epoch, epoch + 2 * hour);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.values.map((value) => value.id),
    [values[0]!.id, values[1]!.id, observation(4).id, values[2]!.id],
  );
  assert.deepEqual(
    (await db.observations(epoch + 500, epoch + hour)).values.map((value) => value.id),
    [values[1]!.id, observation(4).id],
    "a batch that starts before the window still contributes its in-window values",
  );
  assert.equal(await db.purge(), 0);
  assert.equal(objects.values.size, 6, "purge keeps live batches and their markers");
});

test("Blob observations name single-observation objects from before batching", async () => {
  const { db, objects } = fixture();
  await db.observe(observation(1, { at: epoch }));
  const value = observation(2, { at: epoch + 1 }),
    expiresAt = epoch + DAY;
  const index = `${db.prefix}index/${new Date(epoch).toISOString().slice(0, 10)}/${epoch + 1}_${expiresAt}_${digest(value.id)}.json`;
  objects.values.set(index, { text: "{}", etag: String(++objects.version) });
  objects.values.set(`${db.prefix}observations/${digest(value.id)}.json`, {
    text: JSON.stringify({ value, expiresAt, index }),
    etag: String(++objects.version),
  });
  const warn = mock.method(console, "warn", () => {});
  const result = await db.observations(epoch, epoch + 2);
  warn.mock.restore();
  assert.deepEqual(result.values, [observation(1, { at: epoch })]);
  assert.deepEqual(result.reasons, [
    "Turn telemetry could not read 1 of 2 stored objects: 1× single-observation object from before batching",
  ]);
});

test("weekly friction membership is scoped, retry-safe and paginated; concurrent readers seal one snapshot", async () => {
  const { db, objects } = fixture();
  const start = Math.floor(epoch / 1000);
  const other = new BlobStore(objects, "another");
  const marks = Array.from({ length: 49 }, (_, i) => `people.${i.toString(16).padStart(32, "0")}`);
  await db.markFriction(start, marks);
  await db.markFriction(start, marks.slice(0, 3));
  await other.markFriction(start, ["gap"]);
  await db.markFriction(start + 604800, ["gap"]);
  assert.deepEqual(await db.frictionMarks(start, 100), marks);
  assert.equal((await db.frictionMarks(start, 11)).length, 11);
  const window = { from: start, to: start + 604800 };
  const [one, two] = await Promise.all([
    db.sealFriction({ window, status: "withheld" }),
    db.sealFriction({ window, status: "ready", people: 25, top: [], unlinked: [], discovery: [] }),
  ]);
  assert.deepEqual(one, two);
  assert.deepEqual(await db.get(`friction:${start}`), one);
});
