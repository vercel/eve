import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ACTIVE_STATUSES = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

const DEFAULT_API_URL = "https://api.github.com";
const DEFAULT_MAX_PAGES = 3;
const DEFAULT_PER_PAGE = 100;
const REQUEST_TIMEOUT_MS = 10_000;

function parsePositiveInt(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function matchRunToPr(run, prNumber, headSha) {
  const pullRequests = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  if (pullRequests.length > 0) {
    const match = pullRequests.find((pr) => pr?.number === prNumber);
    if (!match) return null;
    return {
      exactPrMatch: true,
      headSha: match.head?.sha || run.head_sha || "",
      baseSha: match.base?.sha || null,
    };
  }

  // Fork PR runs often have an empty `pull_requests` array in GitHub's API.
  // Match same-SHA runs for dedupe (40-char git SHAs are globally unique), but
  // mark exactPrMatch=false so we never cancel an unrelated fork PR.
  if (run.head_sha && run.head_sha === headSha) {
    return {
      exactPrMatch: false,
      headSha: run.head_sha,
      baseSha: null,
    };
  }

  return null;
}

function isSameTarget(match, headSha, baseSha) {
  if (match.headSha !== headSha) return false;
  if (baseSha && match.baseSha && match.baseSha !== baseSha) return false;
  return true;
}

export function classifyPrRuns({ runs, currentRunId, prNumber, headSha, baseSha }) {
  let duplicateOfRunId = null;
  const supersededRunIds = [];

  for (const run of runs) {
    if (!run || typeof run.id !== "number") continue;
    if (run.id >= currentRunId) continue;
    if (run.event && run.event !== "pull_request") continue;

    const match = matchRunToPr(run, prNumber, headSha);
    if (!match) continue;

    const isActive = ACTIVE_STATUSES.has(run.status);
    const isSuccess = run.status === "completed" && run.conclusion === "success";

    if (isSameTarget(match, headSha, baseSha)) {
      if ((isActive || isSuccess) && duplicateOfRunId === null) {
        duplicateOfRunId = run.id;
      }
      continue;
    }

    if (match.exactPrMatch && isActive) {
      supersededRunIds.push(run.id);
    }
  }

  return {
    duplicate: duplicateOfRunId !== null,
    duplicateOfRunId,
    supersededRunIds: duplicateOfRunId !== null ? [] : supersededRunIds,
  };
}

function buildHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "eve-pr-run-gate",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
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
  maxPages = DEFAULT_MAX_PAGES,
  perPage = DEFAULT_PER_PAGE,
  timeoutMs = REQUEST_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  log = console,
}) {
  if (eventName !== "pull_request") {
    return { duplicate: false, reason: `event:${eventName || "unknown"}`, cancelledRunIds: [] };
  }

  if (eventAction === "labeled") {
    return { duplicate: false, reason: "event-action:labeled", cancelledRunIds: [] };
  }

  const parsedRunId = parsePositiveInt(runId);
  const parsedAttempt = parsePositiveInt(runAttempt) ?? 1;
  const parsedPrNumber = parsePositiveInt(prNumber);

  if (parsedAttempt > 1) {
    return { duplicate: false, reason: `rerun:attempt-${parsedAttempt}`, cancelledRunIds: [] };
  }

  if (!repo || !workflowFile || !parsedRunId || !parsedPrNumber || !headSha || !token) {
    log.warn("[pr-run-gate] Missing required parameters; failing open with duplicate=false.");
    return { duplicate: false, reason: "missing-params", cancelledRunIds: [] };
  }

  const baseApi = apiUrl.replace(/\/+$/u, "");
  const headers = buildHeaders(token);
  const allRuns = [];

  try {
    for (let page = 1; page <= maxPages; page += 1) {
      const params = new URLSearchParams({
        event: "pull_request",
        per_page: String(perPage),
        page: String(page),
      });
      if (headBranch) {
        params.set("branch", headBranch);
      }
      const url = `${baseApi}/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?${params.toString()}`;
      const response = await fetchWithTimeout(
        fetchImpl,
        url,
        { method: "GET", headers },
        timeoutMs,
      );
      if (!response.ok) {
        log.warn(
          `[pr-run-gate] GitHub API returned HTTP ${response.status} listing runs; failing open with duplicate=false.`,
        );
        return { duplicate: false, reason: `api-error:${response.status}`, cancelledRunIds: [] };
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
    return { duplicate: false, reason: "api-exception", cancelledRunIds: [] };
  }

  const classification = classifyPrRuns({
    runs: allRuns,
    currentRunId: parsedRunId,
    prNumber: parsedPrNumber,
    headSha,
    baseSha,
  });

  if (classification.duplicate) {
    log.info(
      `[pr-run-gate] Duplicate PR #${parsedPrNumber} run for ${headSha.slice(0, 7)} (already covered by run ${classification.duplicateOfRunId}); skipping.`,
    );
    return {
      duplicate: true,
      duplicateOfRunId: classification.duplicateOfRunId,
      reason: "duplicate",
      cancelledRunIds: [],
    };
  }

  const cancelledRunIds = [];
  for (const supersededId of classification.supersededRunIds) {
    const cancelUrl = `${baseApi}/repos/${repo}/actions/runs/${supersededId}/cancel`;
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        cancelUrl,
        { method: "POST", headers },
        timeoutMs,
      );
      if (response.status === 202 || response.ok) {
        cancelledRunIds.push(supersededId);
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

  return {
    duplicate: false,
    reason: "proceed",
    cancelledRunIds,
  };
}

export async function runFromEnv(env = process.env, options = {}) {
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
    appendFileSync(env.GITHUB_OUTPUT, `duplicate=${result.duplicate ? "true" : "false"}\n`);
  }

  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runFromEnv();
}
