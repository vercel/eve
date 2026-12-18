import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { Pool } from "pg";
import { Store, databaseConnection, type Sql } from "../../extension/lib/store.js";
import { experiment, observation } from "./fixtures.js";
import { config, BASE, HEAD } from "./fixtures.js";
import { boundFeedback, GitHub } from "../../extension/lib/providers.js";
import { reconcilePublication } from "../../extension/lib/publish.js";
import { authorizeCoordinator, authorizeAnalyst } from "../../extension/lib/delegation.js";

let sql: Sql, stop: () => Promise<void>;
const scopes: string[] = [];
const makeStore = () => {
  const scope = `fixture-${randomUUID()}`;
  scopes.push(scope);
  return new Store(sql, scope, 7, 90);
};
function recoveryKey(fill = "a") {
  return `recovery:${fill.repeat(64).slice(0, 64)}`;
}
function recoveryWrite(revision: string, expected: string | null, key = recoveryKey()) {
  return {
    key,
    expected,
    value: {
      revision,
      head: HEAD,
      heads: [HEAD],
      seal: BASE,
      count: revision.length,
    },
  };
}
before(async () => {
  if (process.env.EVE_SELF_IMPROVEMENT_TEST_DATABASE_URL) {
    const pool = new Pool({
      connectionString: process.env.EVE_SELF_IMPROVEMENT_TEST_DATABASE_URL,
      max: 8,
    });
    sql = pool;
    stop = () => pool.end();
  } else {
    const database = new PGlite();
    await database.waitReady;
    sql = {
      async query(text, values) {
        const result = await database.query(text, values);
        return {
          rows: result.rows,
          rowCount: /^\s*SELECT\b/.test(text) ? result.rows.length : (result.affectedRows ?? 0),
        };
      },
    };
    stop = () => database.close();
  }
});
after(async () => {
  if (scopes.length)
    await sql.query("DELETE FROM eve_evolution_records WHERE namespace=ANY($1)", [scopes]);
  await stop();
});

test("Vercel Postgres defers and refreshes project-scoped OIDC with verified TLS", async () => {
  const calls: unknown[] = [];
  const { options, key } = databaseConnection(
    config({ database: "vercel-postgres" }),
    { PGHOST: "database.fixture", PGPORT: "5432" },
    async (options) => {
      calls.push(options);
      return `synthetic-oidc-${calls.length}`;
    },
  );
  assert.equal(calls.length, 0, "Module/config setup must not request an OIDC token");
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
  assert.equal(options.sslnegotiation, "direct");
  assert.equal(options.maxLifetimeSeconds, 1500);
  assert.equal(options.connectionString, undefined);
  assert.equal(typeof options.password, "function");
  const password = options.password as () => Promise<string>;
  assert.equal(await password(), "synthetic-oidc-1");
  assert.equal(await password(), "synthetic-oidc-2");
  assert.deepEqual(calls, [
    { project: "prj_fixture", team: "team_fixture" },
    { project: "prj_fixture", team: "team_fixture" },
  ]);
  assert.ok(
    !key.includes("synthetic-oidc"),
    "Pool identity must not contain a resolved OIDC token",
  );
  const other = databaseConnection(
    config({
      database: "vercel-postgres",
      project: {
        teamId: "team_other",
        projectId: "prj_other",
        productionUrl: "https://other.example.com",
      },
    }),
    { PGHOST: "database.fixture" },
  );
  assert.notEqual(key, other.key, "Different projects cannot share the first project's OIDC pool");
});
test("Postgres connects only through its dedicated URL or an explicit resolver", () => {
  const { options } = databaseConnection(config({ database: "postgres" }), {
    EVE_SELF_IMPROVEMENT_DATABASE_URL: "postgresql://fixture/records",
    POSTGRES_URL: "postgresql://fixture/unrelated",
    DATABASE_URL: "postgresql://fixture/also-unrelated",
  });
  assert.equal(options.connectionString, "postgresql://fixture/records");
  assert.equal(options.password, undefined);
  const explicit = databaseConnection(
    config({ databaseUrl: () => "postgresql://fixture/explicit" }),
    { EVE_SELF_IMPROVEMENT_DATABASE_URL: "postgresql://fixture/fallback" },
  );
  assert.equal(explicit.options.connectionString, "postgresql://fixture/explicit");
  for (const name of ["POSTGRES_URL", "DATABASE_URL", "EVE_EVOLUTION_DATABASE_URL"])
    assert.throws(
      () =>
        databaseConnection(config({ database: "postgres" }), {
          [name]: "postgresql://fixture/unrelated",
        }),
      /Configure/,
    );
  const vercel = databaseConnection(config({ database: "vercel-postgres" }), {
    PGHOST: "database.fixture",
    POSTGRES_URL: "postgresql://fixture/unrelated",
    DATABASE_URL: "postgresql://fixture/also-unrelated",
  });
  assert.equal(vercel.options.host, "database.fixture");
  assert.equal(vercel.options.connectionString, undefined);
});
test("Vercel Postgres needs explicit opt-in and real project connection settings", () => {
  assert.throws(() => databaseConnection(config(), { PGHOST: "database.fixture" }), /Configure/);
  assert.throws(() => databaseConnection(config({ database: "vercel-postgres" }), {}), /PGHOST/);
  assert.throws(
    () =>
      databaseConnection(config({ database: "vercel-postgres" }), {
        PGHOST: "database.fixture",
        PGPORT: "NaN",
      }),
    /PGPORT/,
  );
});

test("concurrent claims execute only one experiment; releases allow later recovery", async () => {
  const db = makeStore();
  const claims = await Promise.all(Array.from({ length: 8 }, (_, i) => db.acquire(`runner-${i}`)));
  const winner = claims.find(Boolean)!;
  assert.equal(claims.filter(Boolean).length, 1);
  await db.save(winner.lease, experiment());
  await db.release(winner.lease);
  const resumed = await db.acquire("resuming-runner");
  assert.equal(resumed!.experiment!.id, "fixture");
  assert.ok(resumed!.lease.fence > winner.lease.fence);
});
test("Postgres recovery pointers are fenced, reserved and reject missing expected revisions without side effects", async () => {
  const db = makeStore();
  const key = recoveryKey("a");
  const missing = recoveryKey("b");
  const active = (await db.acquire("runner"))!;
  await db.save(active.lease, experiment(), recoveryWrite("rev-1", null, key));
  assert.deepEqual(await db.get(key), recoveryWrite("rev-1", null, key).value);
  await assert.rejects(db.put(key, { revision: "unfenced" }), /fenced save/);
  const beforeActive = structuredClone((await db.active())!.experiment);
  const beforeHistory = structuredClone((await db.get("experiment:fixture"))!);
  await assert.rejects(
    db.save(
      active.lease,
      { ...experiment(), status: "review" },
      recoveryWrite("rev-2", "rev-1", missing),
    ),
    /recovery pointer changed/,
  );
  assert.deepEqual((await db.active())!.experiment, beforeActive);
  assert.deepEqual(await db.get("experiment:fixture"), beforeHistory);
  assert.deepEqual(await db.get(key), recoveryWrite("rev-1", null, key).value);
  assert.equal(await db.get(missing), null);
  await db.release(active.lease);
  const resumed = (await db.acquire("resumed"))!;
  await assert.rejects(
    db.save(
      active.lease,
      { ...experiment(), status: "rejected" },
      recoveryWrite("rev-3", "rev-1", key),
    ),
    /lease/,
  );
  await db.save(resumed.lease, { ...experiment(), status: "review" });
  assert.equal((await db.active())!.lease.owner, "resumed");
  assert.deepEqual(await db.get(key), recoveryWrite("rev-1", null, key).value);
  await sql.query(
    "UPDATE eve_evolution_records SET expires_at=clock_timestamp()-interval '1 day' WHERE namespace=$1 AND key=$2",
    [db.scope, key],
  );
  assert.equal(await db.get(key), null);
  await assert.rejects(
    db.save(resumed.lease, experiment(), recoveryWrite("rev-2", "rev-1", key)),
    /recovery pointer changed/,
  );
  const fresh = recoveryWrite("fresh", null, key);
  await db.save(resumed.lease, experiment(), fresh);
  assert.deepEqual(await db.get(key), fresh.value);
});

test("same-revision Postgres recovery races have exactly one winner", async () => {
  const db = makeStore();
  const key = recoveryKey("c");
  const active = (await db.acquire("runner"))!;
  await db.save(active.lease, experiment(), recoveryWrite("rev-1", null, key));
  const review = { ...experiment(), status: "review" as const, updatedAt: 2 };
  const rejected = {
    ...experiment(),
    status: "rejected" as const,
    updatedAt: 3,
    reason: "same-revision race",
  };
  const results = await Promise.allSettled([
    db.save(active.lease, review, recoveryWrite("rev-2a", "rev-1", key)),
    db.save(active.lease, rejected, recoveryWrite("rev-2b", "rev-1", key)),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  const loser = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
  assert.match(String(loser.reason), /recovery pointer changed/);
  const savedRecovery = (await db.get<{ revision: string }>(key))!;
  const current = (await db.active())!.experiment!;
  const history = (await db.get<{ status: string }>("experiment:fixture"))!;
  if (savedRecovery.revision === "rev-2a") {
    assert.equal(current.status, "review");
    assert.equal(history.status, "review");
    return;
  }
  assert.equal(savedRecovery.revision, "rev-2b");
  assert.equal(current.status, "rejected");
  assert.equal(history.status, "rejected");
});

test("feedback completeness survives Postgres JSONB storage without hiding omitted evidence", async () => {
  const db = makeStore(),
    active = (await db.acquire("reviewer"))!;
  const complete = {
    comments: [{ id: "comment", body: "Complete warning", url: "https://example.com/comment" }],
    reviews: [
      {
        id: "review",
        body: "Review warning",
        state: "COMMENTED",
        submittedAt: "2026-11-20T00:00:00Z",
      },
    ],
    threads: [
      {
        id: "thread",
        resolved: false,
        outdated: false,
        body: "Thread warning",
        canAutoResolve: false,
      },
    ],
  };
  for (const truncated of [false, true]) {
    const raw = structuredClone(complete);
    if (truncated) raw.reviews[0].body = "Long warning ".repeat(1000);
    await db.save(active.lease, {
      ...experiment(),
      status: "review",
      feedback: boundFeedback(raw),
    });
    const restored = (await db.active())!.experiment!.feedback!;
    assert.equal(boundFeedback(restored).truncated, truncated);
    if (!truncated) {
      assert.deepEqual(restored.comments, complete.comments);
      assert.deepEqual(restored.reviews, complete.reviews);
      assert.deepEqual(restored.threads, complete.threads);
      restored.threads[0].body = "Changed warning";
      assert.equal(boundFeedback(restored).truncated, true);
    }
  }
});
test("expired holders cannot save or release a newer fenced claim", async () => {
  const db = makeStore(),
    first = (await db.acquire("old", 0))!;
  const second = (await db.acquire("new"))!;
  await assert.rejects(db.save(first.lease, experiment()), /lease/);
  await db.release(first.lease);
  await db.save(second.lease, { ...experiment(), status: "review" });
  assert.equal((await db.active())!.lease.owner, "new");
});
test("parallel coordinator/writer delegations cannot share the same fenced stage", async () => {
  const db = makeStore(),
    active = (await db.acquire("root"))!;
  await db.save(active.lease, experiment());
  const claims = await Promise.allSettled([
    db.bindSession(active.lease, "coordinatorSession", "one"),
    db.bindSession(active.lease, "coordinatorSession", "two"),
  ]);
  assert.equal(claims.filter((result) => result.status === "fulfilled").length, 1);
  const e = (await db.active())!.experiment!;
  await db.bindSession(active.lease, "coordinatorSession", e.coordinatorSession!);
  await db.bindSession(active.lease, "writerSession", "writer");
  await assert.rejects(
    db.bindSession(active.lease, "writerSession", "other-writer"),
    /already owns/,
  );
});
test("coordinator and analyst require the actual root and immediate parent", async () => {
  const db = makeStore(),
    active = (await db.acquire("cycle-root"))!;
  await db.save(active.lease, { ...experiment(), status: "analyzing" });
  const app = { authenticator: "basic", principalType: "user", principalId: "owner" };
  const ctx: any = {
    session: {
      id: "coordinator",
      auth: { current: app },
      parent: { sessionId: "root-fixture", rootSessionId: "root-fixture" },
    },
  };
  await authorizeCoordinator(config(), ctx, db);
  await assert.rejects(
    authorizeCoordinator(
      config(),
      {
        session: {
          ...ctx.session,
          auth: {
            current: { authenticator: "basic", principalType: "user", principalId: "eve:app" },
          },
        },
      } as any,
      db,
    ),
  );
  await assert.rejects(
    authorizeCoordinator(
      config(),
      {
        session: { ...ctx.session, parent: { sessionId: "copy", rootSessionId: "root-fixture" } },
      } as any,
      db,
    ),
  );
  await assert.rejects(
    authorizeCoordinator(
      config(),
      { session: { ...ctx.session, id: "second-coordinator" } } as any,
      db,
    ),
  );
  const analyst: any = {
    session: {
      id: "analyst",
      auth: { current: app },
      parent: { sessionId: "coordinator", rootSessionId: "root-fixture" },
    },
  };
  await authorizeAnalyst(config(), analyst, db);
  const visitor = { authenticator: "slack", principalType: "user", principalId: "visitor" };
  await assert.rejects(
    authorizeAnalyst(
      config(),
      { session: { ...analyst.session, auth: { current: app, steeredBy: [visitor] } } } as any,
      db,
    ),
  );
  await assert.rejects(authorizeAnalyst(config(), ctx, db));
  await db.release(active.lease);
  await assert.rejects(authorizeAnalyst(config(), analyst, db));
});
test("namespace isolation covers telemetry, experiment decisions and claims", async () => {
  const a = makeStore(),
    b = makeStore();
  await a.put("experiment:same", { status: "rejected" });
  await a.observe(observation(1, { at: Date.now() }));
  assert.equal(await b.get("experiment:same"), null);
  assert.deepEqual((await b.observations(0, Date.now() + 1000)).values, []);
  assert.ok(await a.acquire("one"));
  assert.ok(await b.acquire("two"));
});
test("rejected experiments remain discoverable after interruption and do not become active forever", async () => {
  const db = makeStore(),
    claim = (await db.acquire("runner"))!;
  await db.save(claim.lease, {
    ...experiment(),
    status: "rejected",
    reason: "Hypothesis not reproduced",
  });
  await db.release(claim.lease);
  assert.equal((await db.get<{ status: string }>("experiment:fixture"))!.status, "rejected");
  const next = (await db.acquire("next"))!;
  await db.save(next.lease, null);
  await db.release(next.lease);
  assert.equal(await db.get("active"), null);
  assert.equal((await db.get<{ status: string }>("experiment:fixture"))!.status, "rejected");
});
test("retention physically deletes expired rows without removing the active recovery record", async () => {
  const db = makeStore(),
    active = (await db.acquire("runner"))!;
  await db.save(active.lease, experiment());
  await db.put("expired", { private: "fixture" }, -1);
  const removed = await db.purge();
  assert.equal(removed, 1);
  const physical = await sql.query(
    "SELECT key FROM eve_evolution_records WHERE namespace=$1 AND key='expired'",
    [db.scope],
  );
  assert.equal(physical.rows.length, 0);
  assert.equal((await db.active())!.experiment!.id, "fixture");
});
test("replayed old observations retain their original expiry, not another full retention period", async () => {
  const db = makeStore();
  await db.observe(observation(1, { at: Date.now() - 8 * 86400000 }));
  await db.purge();
  assert.equal((await db.observations(0, Date.now())).values.length, 0);
});
test("event retries are idempotent and list prefixes do not act as SQL wildcards", async () => {
  const db = makeStore(),
    sample = observation(1, { at: Date.now() });
  await db.observe(sample);
  await db.observe(sample);
  assert.equal((await db.observations(0, Date.now() + 1000)).values.length, 1);
  await db.put("experiment:plain", { id: 1 });
  await db.put("experiment:foo_%", { id: 2 });
  assert.deepEqual(await db.list("experiment:foo_%"), [{ id: 2 }]);
});
test("truncated observation windows are explicit, not passing evidence", async () => {
  const db = makeStore();
  await db.init();
  const at = Date.now();
  await sql.query(
    `INSERT INTO eve_evolution_records(namespace,key,value,expires_at) SELECT $1,'observation:bulk-'||n,jsonb_build_object('id',n,'at',$2::bigint),clock_timestamp()+interval '1 day' FROM generate_series(1,10001) n`,
    [db.scope, at],
  );
  const result = await db.observations(at - 1, at + 1);
  assert.equal(result.complete, false);
  assert.equal(result.values.length, 10000);
});
test("a lost signed-commit response reconciles its branch/PR without a second commit", async () => {
  const db = makeStore(),
    active = (await db.acquire("runner"))!;
  const e = {
    ...experiment(),
    publishIntent: {
      expectedHead: BASE,
      digest: "fixture-operation",
      paths: ["agent/tool.ts"],
      summary: "Fixed the reproduced issue",
      addressedThreads: [],
    },
  };
  await db.save(active.lease, e);
  class PublishedGit extends GitHub {
    commits = 0;
    prs = 0;
    override async branch() {
      return HEAD;
    }
    override async graphql<T = any>(): Promise<T> {
      this.commits++;
      throw new Error("Commit should be reconciled, not repeated");
    }
    override async findPr() {
      return this.prs ? { number: 1, html_url: "https://github.com/fixture/agent/pull/1" } : null;
    }
    override async api<T = any>(path: string): Promise<T> {
      if (path.includes("/commits/"))
        return {
          commit: {
            verification: { verified: true },
            message: "Eve-Evolution-Operation: fixture-operation",
            committer: { date: "2026-11-12T00:00:00Z" },
          },
        } as T;
      this.prs++;
      return { number: 1, html_url: "https://github.com/fixture/agent/pull/1" } as T;
    }
  }
  const git = new PublishedGit(config());
  assert.equal(await reconcilePublication(config(), { ...active, experiment: e }, git, db), true);
  assert.equal(git.commits, 0);
  assert.equal(git.prs, 1);
  const recovered = (await db.active())!.experiment!;
  assert.equal(recovered.status, "review");
  assert.equal(recovered.candidate!.head, HEAD);
  assert.equal(
    recovered.publishIntent,
    undefined,
    "Completed intents must not consume the next requested review fix",
  );
  assert.equal(
    await reconcilePublication(config(), { ...active, experiment: recovered }, git, db),
    false,
  );
  assert.equal(git.prs, 1);
});

test("Postgres writes a batch of observations in one statement and ignores duplicates", async () => {
  const db = makeStore();
  const now = Date.now();
  const values = [observation(1, { at: now - 2000 }), observation(2, { at: now - 1000 })];
  await db.observeMany(values);
  await db.observeMany([...values, observation(3, { at: now - 500 })]);
  await db.observeMany([]);
  const result = await db.observations(now - 10_000, now);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.values.map((value) => value.id),
    [observation(1).id, observation(2).id, observation(3).id],
  );
});

test("Postgres deduplicates friction membership, expires it by week and keeps the first sealed snapshot", async () => {
  const db = makeStore();
  const week = Math.floor(Date.now() / 1000) - 604800;
  const person = `people.${"a".repeat(32)}`;
  await db.markFriction(week, [person, "day-1"]);
  await db.markFriction(week, [person]);
  await db.markFriction(week - 2 * 604800, [person]);
  assert.deepEqual((await db.frictionMarks(week, 10)).sort(), ["day-1", person]);
  assert.equal((await db.frictionMarks(week, 1)).length, 1);
  assert.deepEqual(await db.frictionMarks(week - 2 * 604800, 10), []);
  const window = { from: week, to: week + 604800 };
  const original = await db.sealFriction({ window, status: "withheld" });
  assert.deepEqual(
    await db.sealFriction({
      window,
      status: "ready",
      people: 22,
      top: [],
      unlinked: [],
      discovery: [],
    }),
    original,
  );
  assert.deepEqual(await db.get(`friction:${week}`), original);
  assert.equal(await db.purge(), 1);
});
