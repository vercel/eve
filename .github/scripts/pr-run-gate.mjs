import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ACTIVE_STATUSES = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

const DEFAULT_API_URL = "https://api.github.com";
const DEFAULT_MAX_PAGES = 3;
const DEFAULT_PER_PAGE = 100;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 20_000;
const DEFAULT_MAX_WAIT_MS = 50 * 60 * 1000;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const REPO_RE = /^(?!\.\.?\/)[A-Za-z0-9_.-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/u;
const RUN_TITLE_RE = /^PR #(\d+) \[base:([0-9a-f]{40})\](?:\s|$)/iu;
const LABELED_RUN_TITLE_RE = /^PR #\d+ \[labeled\](?:\s|$)/iu;
const CANONICAL_MARKER_STEP = "Mark canonical run";

function parsePositiveInt(value) {
  const text =
    typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/u.test(text)) return null;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseRunMetadata(title) {
  if (typeof title !== "string") return null;
  const match = RUN_TITLE_RE.exec(title);
  if (!match) return null;
  const prNumber = parsePositiveInt(match[1]);
  if (!prNumber) return null;
  return { prNumber, baseSha: match[2].toLowerCase() };
}

function matchRunToPr(run, prNumber) {
  const headSha = typeof run.head_sha === "string" ? run.head_sha.toLowerCase() : "";
  if (!headSha) return null;

  const title = run.display_title ?? run.name ?? "";
  if (LABELED_RUN_TITLE_RE.test(title)) return null;

  const metadata = parseRunMetadata(title);
  if (metadata) {
    if (metadata.prNumber !== prNumber) return null;
    return { headSha, baseSha: metadata.baseSha };
  }

  const pullRequests = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  if (pullRequests.some((pr) => pr?.number === prNumber)) {
    return { headSha, baseSha: null };
  }

  return null;
}

function isSameTarget(match, headSha, baseSha) {
  return (
    Boolean(headSha) && Boolean(baseSha) && match.headSha === headSha && match.baseSha === baseSha
  );
}

export function classifyPrRuns({ runs, currentRunId, prNumber, headSha, baseSha }) {
  const normalizedHead = typeof headSha === "string" ? headSha.toLowerCase() : "";
  const normalizedBase = typeof baseSha === "string" ? baseSha.toLowerCase() : "";
  const candidates = [];
  const supersededRunIds = [];

  for (const run of runs) {
    if (!run || !Number.isSafeInteger(run.id) || run.id <= 0) continue;
    if (run.id >= currentRunId) continue;
    // Review runs can be superseded, but never stand in for a PR run.
    // Their pull_requests entry tracks the live head, not the reviewed SHA.
    if (run.event === "pull_request_review") {
      if (
        ACTIVE_STATUSES.has(run.status) &&
        run.pull_requests?.some((pr) => pr.number === prNumber) &&
        run.head_sha &&
        run.head_sha.toLowerCase() !== normalizedHead
      ) {
        supersededRunIds.push(run.id);
      }
      continue;
    }
    if (run.event && run.event !== "pull_request") continue;

    const match = matchRunToPr(run, prNumber);
    if (!match) continue;

    const isActive = ACTIVE_STATUSES.has(run.status);
    const isSuccess = run.status === "completed" && run.conclusion === "success";

    if (isSameTarget(match, normalizedHead, normalizedBase)) {
      if (isActive || isSuccess) {
        candidates.push({ id: run.id, active: isActive });
      }
      continue;
    }

    if (isActive) {
      supersededRunIds.push(run.id);
    }
  }

  candidates.sort((a, b) => a.id - b.id);
  return { candidates, supersededRunIds };
}

function isDuplicateMirrorJobs(jobs) {
  if (!Array.isArray(jobs)) return false;
  for (const job of jobs) {
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    const markerStep = steps.find((step) => step?.name === CANONICAL_MARKER_STEP);
    if (markerStep && markerStep.status === "completed" && markerStep.conclusion !== "success") {
      return true;
    }
    if (markerStep && markerStep.status === undefined && markerStep.conclusion !== "success") {
      return true;
    }
  }
  return false;
}

export function isVerifiedCanonicalSuccess(jobs) {
  if (!Array.isArray(jobs) || jobs.length === 0) return false;
  let hasCanonicalMarker = false;
  let hasSucceededWorkJob = false;

  for (const job of jobs) {
    if (!job || typeof job.name !== "string") continue;
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const markerStep = steps.find((step) => step?.name === CANONICAL_MARKER_STEP);
    if (markerStep) {
      if (markerStep.conclusion !== "success") return false;
      hasCanonicalMarker = true;
    }
    const isGateJob =
      job.name === "gate" ||
      job.name === "clear-acknowledgement" ||
      job.name.startsWith("route / ") ||
      job.name.endsWith(" / decide") ||
      job.name.endsWith(" / wait");
    if (!isGateJob && job.conclusion === "success") {
      hasSucceededWorkJob = true;
    }
  }

  return hasCanonicalMarker && hasSucceededWorkJob;
}

function githubHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "eve-pr-run-gate",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function fetchRunJobs({
  baseApi,
  repo,
  runId,
  headers,
  fetchImpl,
  perPage = DEFAULT_PER_PAGE,
}) {
  const jobs = [];
  for (let page = 1; page <= DEFAULT_MAX_PAGES; page += 1) {
    const params = new URLSearchParams({
      filter: "latest",
      per_page: String(perPage),
      page: String(page),
    });
    const url = `${baseApi}/repos/${repo}/actions/runs/${runId}/jobs?${params.toString()}`;
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) {
        throw new Error(`HTTP ${response.status} listing jobs for run ${runId}`);
      }
      return null;
    }
    const payload = await response.json();
    const pageJobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
    jobs.push(...pageJobs);
    if (pageJobs.length < perPage) {
      break;
    }
  }
  return jobs;
}

export async function evaluatePrRunGate({
  repo,
  workflowFile,
  runId,
  runAttempt = 1,
  eventName,
  eventAction = "",
  prNumber,
  headSha,
  baseSha = "",
  headBranch = "",
  token,
  apiUrl = DEFAULT_API_URL,
  perPage = DEFAULT_PER_PAGE,
  fetchImpl = globalThis.fetch,
  log = console,
}) {
  if (eventName !== "pull_request" || eventAction === "labeled") {
    return { duplicate: false, duplicateOfRunId: null, canonicalVerified: false };
  }

  const parsedRunId = parsePositiveInt(runId);
  const parsedAttempt = parsePositiveInt(runAttempt) ?? 1;
  const parsedPrNumber = parsePositiveInt(prNumber);

  if (parsedAttempt > 1) {
    return { duplicate: false, duplicateOfRunId: null, canonicalVerified: false };
  }

  if (
    !REPO_RE.test(repo) ||
    !workflowFile ||
    !parsedRunId ||
    !parsedPrNumber ||
    !headSha ||
    !baseSha ||
    !token
  ) {
    log.warn("[pr-run-gate] Missing or invalid parameters; failing open with duplicate=false.");
    return { duplicate: false, duplicateOfRunId: null, canonicalVerified: false };
  }

  const baseApi = apiUrl.replace(/\/+$/u, "");
  const headers = githubHeaders(token);
  const allRuns = [];

  try {
    for (let page = 1; page <= DEFAULT_MAX_PAGES; page += 1) {
      const params = new URLSearchParams({
        per_page: String(perPage),
        page: String(page),
      });
      if (headBranch) {
        params.set("branch", headBranch);
      }
      const url = `${baseApi}/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?${params.toString()}`;
      const response = await fetchImpl(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        log.warn(
          `[pr-run-gate] GitHub API returned HTTP ${response.status} listing runs; failing open with duplicate=false.`,
        );
        return { duplicate: false, duplicateOfRunId: null, canonicalVerified: false };
      }
      const payload = await response.json();
      const pageRuns = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
      allRuns.push(...pageRuns);
      if (pageRuns.length < perPage) {
        break;
      }
    }
  } catch (error) {
    log.warn(
      `[pr-run-gate] Failed to query GitHub API (${error instanceof Error ? error.message : String(error)}); failing open with duplicate=false.`,
    );
    return { duplicate: false, duplicateOfRunId: null, canonicalVerified: false };
  }

  const { candidates, supersededRunIds } = classifyPrRuns({
    runs: allRuns,
    currentRunId: parsedRunId,
    prNumber: parsedPrNumber,
    headSha,
    baseSha,
  });

  for (const candidate of candidates) {
    if (candidate.active) {
      try {
        const jobs = await fetchRunJobs({
          baseApi,
          repo,
          runId: candidate.id,
          headers,
          fetchImpl,
          perPage,
        });
        if (jobs && isDuplicateMirrorJobs(jobs)) {
          log.info(
            `[pr-run-gate] Skipping active duplicate mirror run ${candidate.id}; looking for canonical run.`,
          );
          continue;
        }
      } catch (error) {
        log.warn(
          `[pr-run-gate] Could not inspect active run ${candidate.id} jobs (${error instanceof Error ? error.message : String(error)}); waiting on it.`,
        );
      }
      log.info(
        `[pr-run-gate] Duplicate PR #${parsedPrNumber} run for ${headSha.slice(0, 7)} (waiting on active run ${candidate.id}).`,
      );
      return { duplicate: true, duplicateOfRunId: candidate.id, canonicalVerified: false };
    }

    try {
      const jobs = await fetchRunJobs({
        baseApi,
        repo,
        runId: candidate.id,
        headers,
        fetchImpl,
        perPage,
      });
      if (jobs && isVerifiedCanonicalSuccess(jobs)) {
        log.info(
          `[pr-run-gate] Duplicate PR #${parsedPrNumber} run for ${headSha.slice(0, 7)} (already verified by run ${candidate.id}); skipping.`,
        );
        return { duplicate: true, duplicateOfRunId: candidate.id, canonicalVerified: true };
      }
      log.warn(
        `[pr-run-gate] Ignoring completed run ${candidate.id} (not a verified test-bearing canonical run).`,
      );
    } catch (error) {
      log.warn(
        `[pr-run-gate] Failed to verify jobs for run ${candidate.id} (${error instanceof Error ? error.message : String(error)}); continuing.`,
      );
    }
  }

  for (const supersededId of supersededRunIds) {
    const cancelUrl = `${baseApi}/repos/${repo}/actions/runs/${supersededId}/cancel`;
    try {
      const response = await fetchImpl(cancelUrl, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        log.info(
          `[pr-run-gate] Cancelled superseded run ${supersededId} for PR #${parsedPrNumber}.`,
        );
      } else if (response.status === 409) {
        log.info(`[pr-run-gate] Superseded run ${supersededId} already completed (HTTP 409).`);
      } else {
        log.warn(
          `[pr-run-gate] Could not cancel superseded run ${supersededId} (HTTP ${response.status}); continuing.`,
        );
      }
    } catch (error) {
      log.warn(
        `[pr-run-gate] Error cancelling superseded run ${supersededId} (${error instanceof Error ? error.message : String(error)}); continuing.`,
      );
    }
  }

  return { duplicate: false, duplicateOfRunId: null, canonicalVerified: false };
}

export async function waitForCanonicalRun({
  repo,
  canonicalRunId,
  token,
  apiUrl = DEFAULT_API_URL,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  perPage = DEFAULT_PER_PAGE,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowImpl = Date.now,
  log = console,
}) {
  const parsedRunId = parsePositiveInt(canonicalRunId);
  if (!REPO_RE.test(repo) || !parsedRunId || !token) {
    log.warn("[pr-run-gate] Missing or invalid wait parameters; failing closed.");
    return { passed: false };
  }

  const baseApi = apiUrl.replace(/\/+$/u, "");
  const headers = githubHeaders(token);
  const runUrl = `${baseApi}/repos/${repo}/actions/runs/${parsedRunId}`;
  const deadline = nowImpl() + maxWaitMs;
  let consecutiveErrors = 0;

  while (true) {
    try {
      const response = await fetchImpl(runUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) {
          consecutiveErrors += 1;
          log.warn(
            `[pr-run-gate] Transient HTTP ${response.status} polling run ${parsedRunId} (${consecutiveErrors}/${MAX_CONSECUTIVE_POLL_ERRORS}).`,
          );
          if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            return { passed: false };
          }
        } else {
          log.warn(`[pr-run-gate] HTTP ${response.status} polling run ${parsedRunId}; failing.`);
          return { passed: false };
        }
      } else {
        const run = await response.json();
        if (run?.status === "completed") {
          if (run.conclusion !== "success") {
            log.warn(
              `[pr-run-gate] Canonical run ${parsedRunId} completed with conclusion=${run.conclusion ?? "unknown"}. Re-run https://github.com/${repo}/actions/runs/${parsedRunId} or use "Re-run all jobs" on this run.`,
            );
            return { passed: false };
          }
          const jobs = await fetchRunJobs({
            baseApi,
            repo,
            runId: parsedRunId,
            headers,
            fetchImpl,
            perPage,
          });
          consecutiveErrors = 0;
          if (!jobs || !isVerifiedCanonicalSuccess(jobs)) {
            log.warn(
              `[pr-run-gate] Canonical run ${parsedRunId} concluded success without verified non-gate jobs.`,
            );
            return { passed: false };
          }
          log.info(`[pr-run-gate] Canonical run ${parsedRunId} completed with verified success.`);
          return { passed: true };
        }
        consecutiveErrors = 0;
        log.info(
          `[pr-run-gate] Waiting for canonical run ${parsedRunId} (status=${run?.status ?? "unknown"})...`,
        );
      }
    } catch (error) {
      consecutiveErrors += 1;
      log.warn(
        `[pr-run-gate] Error polling run ${parsedRunId} (${error instanceof Error ? error.message : String(error)}; ${consecutiveErrors}/${MAX_CONSECUTIVE_POLL_ERRORS}).`,
      );
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        return { passed: false };
      }
    }

    if (nowImpl() >= deadline) {
      log.warn(`[pr-run-gate] Timed out waiting for canonical run ${parsedRunId}.`);
      return { passed: false };
    }
    await sleepImpl(pollIntervalMs);
  }
}

export async function runFromEnv(env = process.env, options = {}) {
  if (env.GATE_MODE === "wait") {
    return waitForCanonicalRun({
      repo: env.GITHUB_REPOSITORY ?? "",
      canonicalRunId: env.CANONICAL_RUN_ID ?? "",
      token: env.GH_TOKEN ?? "",
      apiUrl: env.GITHUB_API_URL || DEFAULT_API_URL,
      ...options,
    });
  }

  const result = await evaluatePrRunGate({
    repo: env.GITHUB_REPOSITORY ?? "",
    workflowFile: env.WORKFLOW_FILE ?? "",
    runId: env.GITHUB_RUN_ID ?? "",
    runAttempt: env.GITHUB_RUN_ATTEMPT ?? "1",
    eventName: env.GITHUB_EVENT_NAME ?? "",
    eventAction: env.GITHUB_EVENT_ACTION ?? "",
    prNumber: env.PR_NUMBER ?? "",
    headSha: env.HEAD_SHA ?? "",
    baseSha: env.BASE_SHA ?? "",
    headBranch: env.HEAD_BRANCH ?? "",
    token: env.GH_TOKEN ?? "",
    apiUrl: env.GITHUB_API_URL || DEFAULT_API_URL,
    ...options,
  });

  if (env.GITHUB_OUTPUT) {
    appendFileSync(
      env.GITHUB_OUTPUT,
      [
        `duplicate=${result.duplicate ? "true" : "false"}`,
        `duplicate_of=${result.duplicateOfRunId ?? ""}`,
        `canonical_verified=${result.canonicalVerified ? "true" : "false"}`,
      ].join("\n") + "\n",
    );
  }

  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runFromEnv();
  if ("passed" in result && !result.passed) {
    process.exit(1);
  }
}
