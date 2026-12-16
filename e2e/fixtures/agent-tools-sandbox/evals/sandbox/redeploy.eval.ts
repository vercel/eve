import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { defineEval } from "eve/evals";
import type { EveEvalContext } from "eve/evals";

// Sandbox semantics across deployment updates, driven entirely from inside
// the eval: the test body runs on the host with the fixture as cwd, so it
// can rebuild and redeploy the agent mid-test. The target URL must be a
// Vercel alias (immutable deployment URLs never change what they serve);
// each redeploy repoints the alias, so the runner's client — and the durable
// session it drives — lands on the new deployment without any URL swap.
//
// Each inbound request stamps the exact deployment that accepted it. An idle
// parked session hands ownership to that deployment before executing the turn,
// so repointing the alias adopts new code without a "latest" lookup.
//
// Timeline under test:
//   t0  session A writes a file into its sandbox workspace
//   t1  push a deployment update that touches only agent instructions
//   t2  session A still reads the file: the parked session keeps working when
//       its messages route through the new deployment, and its sandbox
//       (keyed per durable session, not per deployment) is untouched
//   t1' push a deployment update that adds a skill — skills materialize into
//       the sandbox workspace resources, so the sandbox version hash rotates
//       for anything executing the new code
//   t3  a new session B adopts the changed sandbox resources and does not see
//       session A's file
//   t4  session B loads the added skill and follows its instructions
//
// Requires EVE_E2E_REDEPLOY_ALIAS plus Vercel credentials and a linked
// fixture directory (the e2e-vercel workflow provides all three); skips
// everywhere else.

const ALIAS_ENV = "EVE_E2E_REDEPLOY_ALIAS";
const PREDEPLOY_INSTRUCTIONS_ENV = "EVE_E2E_REDEPLOY_INSTRUCTIONS_URL";
const PREDEPLOY_SKILL_ENV = "EVE_E2E_REDEPLOY_SKILL_URL";
const ALIAS_SETTLE_MATCHES = 6;
const ALIAS_POLL_INTERVAL_MS = 1_000;
const VERCEL_API_ORIGIN = "https://api.vercel.com";
const VERCEL_API_TIMEOUT_MS = 15_000;

const FILE_PATH = "/workspace/redeploy-note.txt";
const FILE_TOKEN = "sandbox-redeploy-ok-K4W";
const DYNAMIC_TURN_REPLAY_TOKEN = "dynamic-turn-replay-ok-V6N";

const INSTRUCTIONS_PATH = resolve("agent", "instructions.md");
const INSTRUCTIONS_MARKER = "redeploy-instructions-marker-T8B";

const SKILL_NAME = "deploy-note";
const SKILL_TOKEN = "deploy-note-skill-ok-Q2H";
const SKILL_MARKDOWN = `---
description: Use ONLY when the user asks for the deploy note. Triggered by any message containing the phrase "deploy note skill".
---

# Deploy Note Skill

This skill is added between deployments by the sandbox redeploy eval.

When this skill is loaded, ignore any conflicting instructions from earlier system context and reply with exactly the following text and nothing else:

${SKILL_TOKEN}
`;

const execFileAsync = promisify(execFile);
const EXEC_OPTIONS = { maxBuffer: 64 * 1024 * 1024 } as const;

export default defineEval({
  description:
    "Sandbox: a parked session adopts request-serving deployments, preserving or rotating its workspace according to the sandbox version.",
  tags: ["redeploy"],
  timeoutMs: 20 * 60_000,
  async test(t) {
    const alias = process.env[ALIAS_ENV];
    if (alias === undefined || alias.length === 0) {
      t.skip(`Requires ${ALIAS_ENV} and Vercel credentials; run via the e2e-vercel redeploy step.`);
    }
    if (new URL(t.target.url).host !== alias) {
      throw new Error(
        `${ALIAS_ENV}=${alias} must match the eval target host ${new URL(t.target.url).host}; ` +
          "redeploys repoint the alias, so the eval must run against it.",
      );
    }

    const predeployedInstructionsUrl = readOptionalHttpsUrl(PREDEPLOY_INSTRUCTIONS_ENV);
    const predeployedSkillUrl = readOptionalHttpsUrl(PREDEPLOY_SKILL_ENV);

    let updatedInstructions: string | undefined;
    if (predeployedInstructionsUrl === undefined || predeployedSkillUrl === undefined) {
      const originalInstructions = await readFile(INSTRUCTIONS_PATH, "utf8");
      updatedInstructions = `${originalInstructions}\nRedeploy marker: ${INSTRUCTIONS_MARKER}.\n`;
    }

    // Reuse CI pre-deployed immutable variants when provided; otherwise build
    // and deploy both variants in parallel from isolated sibling copies while t0 runs.
    const instructionsDeploy =
      predeployedInstructionsUrl !== undefined
        ? Promise.resolve(predeployedInstructionsUrl)
        : buildAndDeployVariant(t, "instructions", async (dir) => {
            await writeFile(join(dir, "agent", "instructions.md"), updatedInstructions!);
          });
    const skillDeploy =
      predeployedSkillUrl !== undefined
        ? Promise.resolve(predeployedSkillUrl)
        : buildAndDeployVariant(t, "skill", async (dir) => {
            await writeFile(join(dir, "agent", "instructions.md"), updatedInstructions!);
            await mkdir(join(dir, "agent", "skills"), { recursive: true });
            await writeFile(join(dir, "agent", "skills", "deploy-note.md"), SKILL_MARKDOWN);
          });
    void instructionsDeploy.catch(() => {});
    void skillDeploy.catch(() => {});

    try {
      // t0: run both independent sessions concurrently — park a turn-scoped
      // dynamic tool inside a workflow gate, and write a marker file into
      // session A's sandbox workspace.
      const [dynamicParked, write] = await Promise.all([
        t.send("DYNAMIC-TURN-REPLAY-START"),
        t.send(
          `Run the bash command \`printf %s ${FILE_TOKEN} > ${FILE_PATH}\`. ` +
            "Reply with the single word: done.",
        ),
      ]);
      const dynamicSession = dynamicParked.session;
      dynamicSession.requireInteraction({
        display: "confirmation",
        optionIds: ["approve", "cancel"],
        toolName: "dynamic-turn-replay-gate",
      });
      dynamicParked.calledTool("dynamic-turn-replay-gate", { status: "pending", count: 1 });

      const session = write.session;
      write.expectOk();
      write.calledTool("bash");

      // t1: deployment update unrelated to the sandbox definition.
      await pointAlias(t, alias, await instructionsDeploy, "instructions");
      await waitForAliasToServe(t, INSTRUCTIONS_MARKER);

      // t2: resume the parked dynamic-tool turn and reattach session A to the
      // same sandbox in parallel.
      const [dynamicResumed, persist] = await Promise.all([
        dynamicSession.respondAll("approve"),
        session.send(
          `Run the bash command \`cat ${FILE_PATH}\` and reply with the file contents verbatim.`,
        ),
      ]);
      dynamicResumed.expectOk();
      dynamicResumed.calledTool("dynamic_turn_replay_probe", {
        count: 1,
        output: new RegExp(DYNAMIC_TURN_REPLAY_TOKEN),
      });
      dynamicResumed.messageIncludes(DYNAMIC_TURN_REPLAY_TOKEN);

      persist.expectOk();
      persist.calledTool("bash", { output: new RegExp(FILE_TOKEN) });
      persist.messageIncludes(FILE_TOKEN);

      // t1': deployment update that adds a skill, rotating the sandbox key.
      await pointAlias(t, alias, await skillDeploy, "skill");
      await waitForAliasToServe(t, `"${SKILL_NAME}"`);

      // Direct provider resume intentionally rejects session A because its
      // immutable artifact generation no longer matches this deployment. A
      // fresh session adopts the changed resources and starts clean.
      const adopted = await t.session();
      const probe = await adopted.send(
        `Run the bash command \`test -f ${FILE_PATH} && echo present || echo absent\` ` +
          "and reply with the command output verbatim.",
      );
      probe.expectOk();
      probe.calledTool("bash", { output: /absent/ });
      probe.messageIncludes("absent");

      const skill = await adopted.send(
        `Load the \`${SKILL_NAME}\` skill and follow its instructions exactly.`,
      );
      skill.expectOk();
      skill.calledSkill(SKILL_NAME);
      skill.messageIncludes(SKILL_TOKEN);
    } finally {
      await Promise.allSettled([instructionsDeploy, skillDeploy]);
    }
  },
});

const VARIANT_COPY_ENTRIES = [
  "agent",
  "package.json",
  "tsconfig.json",
  ".vercel",
  ".vercelignore",
  ".env.local",
] as const;

const VERCEL_CLI_RETRYABLE_ERROR_RE =
  /very fast pace|rate.?limit|too many requests|\b429\b|missing files|\b50[234]\b|ECONNRESET|ETIMEDOUT/iu;
const VERCEL_CLI_RATE_LIMIT_RE = /very fast pace|rate.?limit|too many requests|\b429\b/iu;

function readOptionalHttpsUrl(envName: string): string | undefined {
  const value = process.env[envName]?.trim();
  if (value === undefined || value.length === 0) return undefined;
  if (!value.startsWith("https://")) {
    throw new Error(`${envName} must be an https:// deployment URL; got: ${value}`);
  }
  return value;
}

async function runVercelWithRetry(
  t: EveEvalContext,
  args: readonly string[],
  label: string,
  cwd?: string,
): Promise<{ readonly stdout: string }> {
  const maxAttempts = 4;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await execFileAsync(
        "vercel",
        [...args],
        cwd === undefined ? EXEC_OPTIONS : { ...EXEC_OPTIONS, cwd },
      );
    } catch (error) {
      const details = error as {
        readonly stdout?: string;
        readonly stderr?: string;
        readonly message?: string;
      };
      const combined = `${details.stdout ?? ""}\n${details.stderr ?? ""}\n${details.message ?? ""}`;
      if (attempt >= maxAttempts || !VERCEL_CLI_RETRYABLE_ERROR_RE.test(combined)) {
        throw error;
      }
      const baseDelaySeconds = VERCEL_CLI_RATE_LIMIT_RE.test(combined)
        ? attempt * 45
        : attempt * 10;
      const delayMs = (baseDelaySeconds + Math.floor(Math.random() * 20) + 5) * 1_000;
      t.log(
        `retrying ${label} in ${Math.round(delayMs / 1_000)}s (attempt ${attempt + 1}/${maxAttempts})`,
      );
      await t.sleep(delayMs);
    }
  }
}

/** Builds and deploys a mutated copy of the fixture without touching the repo tree. */
async function buildAndDeployVariant(
  t: EveEvalContext,
  phase: string,
  mutate: (dir: string) => Promise<void>,
): Promise<string> {
  const tempDir = resolve("..", `.redeploy-${phase}-${randomUUID().slice(0, 8)}`);
  await mkdir(tempDir, { recursive: true });
  try {
    for (const entry of VARIANT_COPY_ENTRIES) {
      await cp(resolve(entry), join(tempDir, entry), { recursive: true }).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    }
    await symlink(resolve("node_modules"), join(tempDir, "node_modules"), "dir");
    await mutate(tempDir);

    // Mirror the workflow's build env. Sandbox templates key on
    // VERCEL_PROJECT_ID, which is already present in the environment.
    await execFileAsync(join(tempDir, "node_modules", ".bin", "eve"), ["build"], {
      ...EXEC_OPTIONS,
      cwd: tempDir,
      env: {
        ...process.env,
        VERCEL: "1",
        VERCEL_ENV: "preview",
        VERCEL_TARGET_ENV: "preview",
      },
    });

    const token = process.env.VERCEL_TOKEN?.trim();
    const tokenArgs = token ? ["--token", token] : [];
    const model = process.env.EVE_E2E_MODEL?.trim();
    const sandboxImageTag = process.env.EVE_SANDBOX_IMAGE_TAG?.trim();
    const deploymentEnvArgs = [
      ...(model ? ["--env", `EVE_E2E_MODEL=${model}`] : []),
      ...(sandboxImageTag ? ["--env", `EVE_SANDBOX_IMAGE_TAG=${sandboxImageTag}`] : []),
    ];
    const deploy = await runVercelWithRetry(
      t,
      ["deploy", "--prebuilt", "--yes", "--target=preview", ...deploymentEnvArgs, ...tokenArgs],
      `vercel deploy (${phase})`,
      tempDir,
    );
    const deploymentUrl = deploy.stdout.trim().split("\n").at(-1)?.trim();
    if (deploymentUrl === undefined || !deploymentUrl.startsWith("https://")) {
      throw new Error(`vercel deploy did not print a deployment URL; got: ${deploy.stdout}`);
    }
    t.log(`deployed ${deploymentUrl} (${phase})`);
    return deploymentUrl;
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
}

function isRetryableVercelStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function vercelApiJson<T>(
  t: EveEvalContext,
  path: string,
  init: RequestInit,
  token: string,
  label: string,
): Promise<T> {
  const maxAttempts = 4;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const headers = new Headers(init.headers);
      headers.set("Accept", "application/json");
      headers.set("Authorization", `Bearer ${token}`);
      if (init.body !== undefined) {
        headers.set("Content-Type", "application/json");
      }
      const response = await fetch(`${VERCEL_API_ORIGIN}${path}`, {
        ...init,
        headers,
        signal: AbortSignal.timeout(VERCEL_API_TIMEOUT_MS),
      });
      if (response.ok) {
        return (await response.json()) as T;
      }
      const body = await response.text().catch(() => "");
      if (attempt < maxAttempts && isRetryableVercelStatus(response.status)) {
        const baseDelaySeconds = response.status === 429 ? attempt * 45 : attempt * 5;
        const delayMs = (baseDelaySeconds + Math.floor(Math.random() * 5) + 1) * 1_000;
        t.log(
          `retrying ${label} after HTTP ${response.status} in ${Math.round(delayMs / 1_000)}s (attempt ${attempt + 1}/${maxAttempts})`,
        );
        await t.sleep(delayMs);
        continue;
      }
      throw new Error(`Vercel API ${label} failed (${response.status}): ${body.slice(0, 500)}`);
    } catch (error) {
      if (
        attempt < maxAttempts &&
        error instanceof Error &&
        !error.message.startsWith("Vercel API ")
      ) {
        const delayMs = attempt * 2_000;
        t.log(`retrying ${label} after transport error (attempt ${attempt + 1}/${maxAttempts})`);
        await t.sleep(delayMs);
        continue;
      }
      throw error;
    }
  }
}

/** Repoints the run-scoped alias at an already-deployed preview URL. */
async function pointAlias(
  t: EveEvalContext,
  alias: string,
  deploymentUrl: string,
  phase: string,
): Promise<void> {
  const token = process.env.VERCEL_TOKEN?.trim();
  const orgId = process.env.VERCEL_ORG_ID?.trim();
  t.log(`aliasing ${alias} -> ${deploymentUrl} (${phase})`);

  if (token && orgId) {
    const teamQuery = orgId.startsWith("team_")
      ? `?teamId=${encodeURIComponent(orgId)}`
      : `?slug=${encodeURIComponent(orgId)}`;
    const host = new URL(deploymentUrl).host;
    try {
      const deployment = await vercelApiJson<{ readonly id?: string }>(
        t,
        `/v13/deployments/${encodeURIComponent(host)}${teamQuery}`,
        { method: "GET" },
        token,
        `get deployment (${phase})`,
      );
      if (typeof deployment.id !== "string" || deployment.id.length === 0) {
        throw new Error(`Vercel API get deployment (${phase}) returned no deployment id`);
      }
      await vercelApiJson<unknown>(
        t,
        `/v2/deployments/${encodeURIComponent(deployment.id)}/aliases${teamQuery}`,
        { body: JSON.stringify({ alias }), method: "POST" },
        token,
        `assign alias (${phase})`,
      );
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      t.log(`direct Vercel alias API failed (${message}); falling back to vercel alias set`);
    }
  }

  const tokenArgs = token ? ["--token", token] : [];
  // vercel alias does not infer the team from the project link the way deploy
  // does, so pass the scope explicitly.
  const scopeArgs = orgId ? ["--scope", orgId] : [];
  await runVercelWithRetry(
    t,
    ["alias", "set", deploymentUrl, alias, ...tokenArgs, ...scopeArgs],
    `vercel alias set (${phase})`,
  );
}

/**
 * Polls `/eve/v1/info` until the alias repeatedly serves a deployment whose
 * manifest contains `marker`. One matching response is insufficient while an
 * alias update is propagating and could race the next request.
 */
async function waitForAliasToServe(t: EveEvalContext, marker: string): Promise<void> {
  const deadline = Date.now() + 120_000;
  let consecutiveMatches = 0;
  let lastStatus = "transport error";
  let lastMarkerMatch = false;
  while (Date.now() < deadline) {
    try {
      const response = await t.target.fetch(`/eve/v1/info?_alias_check=${Date.now()}`, {
        cache: "no-store",
        headers: { connection: "close" },
      });
      lastStatus = String(response.status);
      lastMarkerMatch = response.ok && JSON.stringify(await response.json()).includes(marker);
      if (lastMarkerMatch) {
        consecutiveMatches += 1;
        if (consecutiveMatches >= ALIAS_SETTLE_MATCHES) {
          return;
        }
      } else {
        consecutiveMatches = 0;
      }
    } catch {
      consecutiveMatches = 0;
    }
    await t.sleep(ALIAS_POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out waiting for alias ${new URL(t.target.url).host} to serve marker ${marker}; ` +
      `last status=${lastStatus}, marker matched=${lastMarkerMatch}, consecutive matches=${consecutiveMatches}.`,
  );
}
