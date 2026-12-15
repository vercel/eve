import { randomUUID } from "node:crypto";
import { bindings } from "./controller.js";
import { configuredHmacSecret, credential, hmacSecret, type Config } from "./config.js";
import { ensurePseudonymKey } from "./observe.js";
import { readAgentRuns } from "./agent-runs.js";
import { readTraces } from "./traces.js";
import { openIndependent, checkout } from "./hosted.js";
import { errorSummary, GitHub, Vercel } from "./providers.js";
import { store, storageBackend } from "./store.js";
import { verifyRelease } from "./verify.js";
import type { Check, Experiment } from "./types.js";

const STALE_CYCLE_HOURS = 48;

class StageError extends Error {
  constructor(
    readonly stage: string,
    readonly summary: string,
  ) {
    super(`${stage}: ${summary}`);
  }
}
async function stage<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new StageError(name, errorSummary(error));
  }
}

async function installationIncludes(git: GitHub): Promise<boolean> {
  for (let page = 1; page <= 10; page++) {
    const result = await git
      .api(`/installation/repositories?per_page=100&page=${page}`)
      .catch(() => undefined);
    const repositories: { full_name?: string }[] = Array.isArray(result?.repositories)
      ? result.repositories
      : [];
    if (repositories.some((entry) => entry.full_name?.toLowerCase() === git.repo.toLowerCase()))
      return true;
    if (repositories.length < 100) return false;
  }
  return false;
}

export async function checkReadiness(
  c: Config,
  options: { sandbox?: boolean; production?: boolean } = {},
): Promise<Check[]> {
  const checks: Check[] = [];
  const probe = async (name: string, run: () => Promise<string>) => {
    try {
      checks.push({ name, status: "passed", reason: await run() });
    } catch (error) {
      console.error("[self-improvement] readiness check failed:", {
        check: name,
        error: errorSummary(error),
      });
      const cause =
        error instanceof StageError ? `${error.stage} (${error.summary})` : errorSummary(error);
      checks.push({
        name,
        status: "failed",
        reason: `${name} failed at ${cause}; inspect the configured capability or private setup/provider logs. Credentials and provider bodies withheld.`,
      });
    }
  };
  await probe("private telemetry key", async () => {
    await ensurePseudonymKey(c);
    hmacSecret(c);
    return configuredHmacSecret(c) === undefined
      ? "Generated pseudonymization key loaded from the private store; identifiers and argument fingerprints are pseudonymized"
      : "Host HMAC key configured; identifiers and argument fingerprints are pseudonymized";
  });
  await probe("credentials", async () => {
    await credential(c, "github");
    await credential(c, "vercel");
    return "Both host-side credential providers resolved; secrets never returned";
  });
  await probe("repository/Vercel identity", async () => (await bindings(c)).reason);
  await probe("durable storage and retention deletion", async () => {
    const db = store(c),
      key = `doctor:${randomUUID()}`;
    await db.put(key, { probe: true }, -1);
    const before = await db.hasRecord(key);
    await db.purge({ recordsOnly: true });
    const after = await db.hasRecord(key);
    if (!before || after) throw new Error("Retention deletion not observed");
    return `${storageBackend(c)}: authenticated write/read and physical expiry deletion verified in this instance's namespace`;
  });
  await probe("Agent Runs metadata", async () => {
    const end = Math.floor(Date.now() / 1000) - 120;
    const evidence = await readAgentRuns(c, { from: end - 3600, to: end });
    if (!evidence.complete)
      throw new StageError("Agent Runs query", evidence.reasons.join("; ") || "incomplete");
    return `Complete query for the last hour; ${evidence.runs.length} real runs. No trace=1 request, titles or conversation text.`;
  });
  if (c.telemetry.traces)
    await probe("Agent Runs traces", async () => {
      const end = Math.floor(Date.now() / 1000) - 120;
      const window = { from: end - 3600, to: end };
      const evidence = await readAgentRuns(c, window);
      if (!evidence.runs.length)
        return "No runs in the last hour to sample; trace access unverified";
      const sample = await readTraces(
        { ...c, telemetry: { ...c.telemetry, traces: { maxRuns: 3, concurrency: 3 } } },
        evidence.runs,
        window,
      );
      if (!sample.coverage.read)
        throw new StageError(
          "trace read",
          sample.coverage.reasons.join("; ") || "no traces returned",
        );
      return `Read ${sample.coverage.read} of ${sample.coverage.requested} sampled traces from the last hour and kept only content-free aggregates`;
    });
  await probe("GitHub source access", async () => {
    const git = new GitHub(c),
      repo = await stage("repository read", () => git.api(`/repos/${git.repo}`));
    const main = await stage("target branch head", () => git.main());
    await stage("package manifest read", () => git.manifest(main));
    if (repo.permissions != null) {
      if (repo.permissions.push === true)
        return "Repository read and reported push authority verified; an actual signed PR remains a separate execution check";
      if (!(await installationIncludes(git)))
        throw new StageError("push permission", "GitHub reported push: false for this token");
      return "Repository read and manifest verified with a GitHub App installation token that includes this repository; GitHub reports push: false for installation tokens, so push authority remains verified by an actual signed PR";
    }
    return "Repository read and manifest verified; GitHub omitted permissions (expected for GitHub App installation tokens), and push authority remains verified by an actual signed PR";
  });
  if (options.sandbox)
    await probe("Vercel-hosted checkout", async () => {
      const sandbox = await openIndependent(c);
      try {
        await checkout(c, sandbox, await new GitHub(c).main());
        return "Real Vercel Sandbox opened and checked out the immutable target with firewall-only authentication";
      } finally {
        await sandbox.delete();
      }
    });
  else
    checks.push({
      name: "Vercel-hosted checkout",
      status: "unavailable",
      reason:
        "Run doctor with checkout: true to exercise real sandbox creation and repository checkout",
    });
  checks.push({
    name: "trusted release executor",
    status: c.release ? "pending" : "unavailable",
    reason: c.release
      ? "Configured outside candidate/build sandboxes; execution is pending a real verified release"
      : "Proposal mode works without deployment credentials. Shipping requires release.deploy backed by a trusted eve CLI release service.",
  });
  const db = store(c);
  try {
    const cycle = await db.get<{ status: string; at: string }>("cycle:last");
    const hours = cycle ? Math.floor((Date.now() - Date.parse(cycle.at)) / 3_600_000) : undefined;
    const ship = c.policy.mode === "ship";
    const stale = hours === undefined || !(hours < STALE_CYCLE_HOURS);
    checks.push({
      name: "last completed cycle",
      status: hours === undefined ? "pending" : ship && stale ? "failed" : "passed",
      reason: `${
        cycle && hours !== undefined
          ? `The last cycle completed ${hours} hour(s) ago at ${cycle.at}: ${cycle.status}.`
          : `No cycle has completed in the last ${c.privacy.ledgerDays} days. There is no built-in schedule: ask the agent for a self-improvement run, then schedule recurring runs if you want them.`
      }${
        ship && stale
          ? ` Ship mode monitors and rolls back releases only while cycles run; keep a recurring schedule at least every ${STALE_CYCLE_HOURS} hours.`
          : ""
      }`,
    });
    const experiments = await db.list<Experiment>("experiment:", 100);
    checks.push({
      name: "signed PR execution",
      status: experiments.some((e) => e.candidate && e.verifiedHead === e.candidate.head)
        ? "passed"
        : "pending",
      reason:
        "Requires a real candidate with a verified signed head and independent clean-sandbox checks; permission reads alone do not prove publishing",
    });
    checks.push({
      name: "rollback execution",
      status: experiments.some((e) =>
        e.release?.rollback?.checks.every((check) => check.status === "passed"),
      )
        ? "passed"
        : "pending",
      reason:
        "Supported rollback is implemented; no claim of observed recovery until a controlled rehearsal or real rollback is recorded",
    });
  } catch {
    checks.push({
      name: "execution history",
      status: "unavailable",
      reason: "Durable execution history could not be read",
    });
  }
  if (options.production) {
    try {
      const deployment = await new Vercel(c).deployment(c.project.productionUrl);
      checks.push(...(await verifyRelease(c, deployment)).checks);
    } catch {
      checks.push({
        name: "production verification",
        status: "failed",
        reason:
          "Exact production identity/authenticated execution/runtime or publisher verification failed; private details withheld",
      });
    }
  } else
    checks.push({
      name: "production verification",
      status: "unavailable",
      reason:
        "Run doctor with production:true after configuring authenticated smoke, runtime and publisher checks",
    });
  return checks;
}
