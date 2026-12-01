#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { cliFailure, isMain } from "./cli.mjs";

import { HARNESSES } from "../src/core/harness-names.ts";

export const COMMENT_MARKER = "<!-- eve-bench-candidate-comparison -->";
const harnesses = new Set(HARNESSES);
const MAX_COMMENT_PAGES = 10;
// Existing PR comments carry swe-lean's markers unqualified, so that dataset keeps them.
const DEFAULT_COMMENT_DATASET = "swe-lean";

/** One bot comment per harness and dataset, so runs on different datasets never overwrite each other. */
export function commentMarker(harness, dataset) {
  const key = [
    harness === "eve" ? undefined : harness,
    dataset === DEFAULT_COMMENT_DATASET ? undefined : dataset,
  ].filter(Boolean);
  return key.length ? `<!-- eve-bench-candidate-comparison:${key.join(":")} -->` : COMMENT_MARKER;
}

export function staleHeadReason(event, candidateRevision, currentHead) {
  if (!event.pull_request && !event.issue?.pull_request) return "event is not a pull request";
  if (event.pull_request && event.pull_request.head?.sha !== candidateRevision)
    return "candidate revision does not match the triggering PR head";
  if (currentHead !== candidateRevision) return "PR head changed while the benchmark was running";
  return null;
}

const skip = (reason) => ({ status: "skipped", reason });

export async function publishComment({ event, report, markdown, api }) {
  if (!event.pull_request && !event.issue?.pull_request) return skip("event is not a pull request");
  const repository = event.repository?.full_name;
  const number = event.pull_request ? event.pull_request.number : event.issue.number;
  if (
    typeof repository !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repository) ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    return skip("invalid PR identity");
  }
  // The comment is keyed by the first live harness; its result must agree with the listed identity.
  const listed = Array.isArray(report.harnesses) ? report.harnesses[0] : undefined;
  const result = listed === undefined ? undefined : report.results?.[listed];
  const candidateRevision =
    result?.provenance?.source?.revision ?? report.manifest?.source?.revision;
  if (typeof candidateRevision !== "string" || !/^[0-9a-f]{40}$/u.test(candidateRevision)) {
    return skip("candidate revision must be an immutable 40-character commit SHA");
  }
  const harness = harnessName(listed);
  const resultHarness = harnessName(result?.harness);
  if (!harnesses.has(harness) || (resultHarness !== undefined && !harnesses.has(resultHarness))) {
    return skip("invalid or missing harness identity");
  }
  if (resultHarness !== undefined && resultHarness !== harness) {
    return skip("conflicting harness identities");
  }
  const dataset = report.manifest?.dataset?.name ?? DEFAULT_COMMENT_DATASET;
  if (typeof dataset !== "string" || !/^[a-z0-9][a-z0-9-]*$/u.test(dataset)) {
    return skip("invalid dataset identity");
  }
  const marker = commentMarker(harness, dataset);
  const pull = await api("GET", `/repos/${repository}/pulls/${number}`);
  if (
    pull?.number !== number ||
    pull.state !== "open" ||
    pull.base?.repo?.full_name !== repository ||
    pull.head?.repo?.full_name !== repository ||
    pull.head?.repo?.fork !== false
  ) {
    return skip("PR must be open, same-repository, and nonfork");
  }
  const stale = staleHeadReason(event, candidateRevision, pull.head.sha);
  if (stale) return { status: "stale", reason: stale };
  const body = `${markdown.trim()}\n\n${marker}`;
  const endpoint = `/repos/${repository}/issues/${number}/comments`;
  const comments = [];
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const batch = await api("GET", `${endpoint}?per_page=100&page=${page}`);
    comments.push(...batch);
    if (batch.length < 100) break;
    if (page === MAX_COMMENT_PAGES) return skip("comment pagination limit exceeded");
  }
  const existing = comments.find(
    (comment) =>
      comment.user?.type === "Bot" &&
      comment.user.login === "github-actions[bot]" &&
      comment.body?.includes(marker),
  );
  if (existing?.body === body) return { status: "unchanged", id: existing.id };
  if (existing) {
    await api("PATCH", `/repos/${repository}/issues/comments/${existing.id}`, { body });
    return { status: "updated", id: existing.id };
  }
  const created = await api("POST", endpoint, { body });
  return { status: "created", id: created.id };
}

function harnessName(value) {
  // JobResults recorded before the harness name was fixed carry the runtime, for example eve@prebuilt.
  return typeof value === "string" ? value.split("@")[0] : value;
}

export function githubApi(token, fetchImpl = fetch) {
  return async (method, path, body) => {
    const response = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "eve-bench-action",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok)
      throw new Error(
        `GitHub API ${method} ${path} failed: ${response.status} ${await response.text()}`,
      );
    return response.status === 204 ? null : response.json();
  };
}

export async function main(argv = process.argv.slice(2)) {
  // The comment body is the compact comment.md; report.md stays the job summary.
  const [reportPath, markdownPath, eventPath] = argv;
  if (!reportPath || !markdownPath || !eventPath)
    throw new Error("Usage: github-publication.mjs <report.json> <comment.md> <event.json>");
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is required for PR publication");
  const [report, markdown, event] = await Promise.all([
    readFile(reportPath, "utf8").then(JSON.parse),
    readFile(markdownPath, "utf8"),
    readFile(eventPath, "utf8").then(JSON.parse),
  ]);
  const result = await publishComment({ event, report, markdown, api: githubApi(token) });
  console.error(`eve-bench comment: ${result.status}${result.reason ? ` (${result.reason})` : ""}`);
}

if (isMain(import.meta.url)) main().catch(cliFailure);
