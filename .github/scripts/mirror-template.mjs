import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_API_URL = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30_000;
const BLOB_UPLOAD_CONCURRENCY = 8;
const ALLOWED_MODES = new Set(["100644", "100755"]);
const REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/u;
const SHA_RE = /^[0-9a-f]{40}$/u;

function normalizeDir(dir, label) {
  const normalized = String(dir ?? "")
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/gu, "");
  if (
    !normalized ||
    normalized.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(dir)}`);
  }
  return normalized;
}

function encodeRefPath(branch) {
  return branch
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Parses `git ls-files -s -z <sourceDir>` output into relative file entries.
 * Only regular (`100644`) and executable (`100755`) files are accepted.
 */
export function parseGitIndexEntries(raw, sourceDir) {
  const prefix = `${normalizeDir(sourceDir, "sourceDir")}/`;
  const entries = [];
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tabIndex = record.indexOf("\t");
    if (tabIndex === -1) {
      throw new Error(`Unexpected git ls-files record: ${JSON.stringify(record)}`);
    }
    const meta = record.slice(0, tabIndex).trim().split(/\s+/u);
    const fullPath = record.slice(tabIndex + 1);
    const [mode, sha] = meta;
    if (!ALLOWED_MODES.has(mode)) {
      throw new Error(
        `Unsupported git mode ${mode} for ${fullPath}; only regular (100644) and executable (100755) files can be mirrored.`,
      );
    }
    if (!SHA_RE.test(sha ?? "")) {
      throw new Error(`Invalid git blob SHA ${JSON.stringify(sha)} for ${fullPath}`);
    }
    if (!fullPath.startsWith(prefix)) {
      throw new Error(`Tracked file ${fullPath} is outside ${prefix}`);
    }
    entries.push({
      mode,
      sha: sha.toLowerCase(),
      relPath: fullPath.slice(prefix.length),
      fullPath,
    });
  }
  entries.sort((left, right) =>
    left.relPath < right.relPath ? -1 : left.relPath > right.relPath ? 1 : 0,
  );
  return entries;
}

export function collectLocalTemplateFiles(repoRoot, sourceDir) {
  const normalized = normalizeDir(sourceDir, "sourceDir");
  const raw = execFileSync("git", ["ls-files", "-s", "-z", "--", normalized], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const entries = parseGitIndexEntries(raw, normalized);
  if (entries.length === 0) {
    throw new Error(`No tracked files found under ${normalized}`);
  }
  return entries.map((entry) => ({
    ...entry,
    absPath: resolve(repoRoot, entry.fullPath),
  }));
}

export function diffTemplateTrees(desiredEntries, existingEntries, targetDir) {
  const prefix = `${normalizeDir(targetDir, "targetDir")}/`;
  const existingByPath = new Map();
  for (const entry of existingEntries) {
    if (entry.type !== "blob") continue;
    existingByPath.set(entry.path, { mode: entry.mode, sha: entry.sha.toLowerCase() });
  }

  const desiredByPath = new Map();
  const added = [];
  const modified = [];
  const modeChangedOnly = [];

  for (const entry of desiredEntries) {
    const targetPath = `${prefix}${entry.relPath}`;
    desiredByPath.set(targetPath, entry);
    const current = existingByPath.get(targetPath);
    if (!current) {
      added.push({ ...entry, targetPath });
      continue;
    }
    if (current.sha !== entry.sha) {
      modified.push({ ...entry, targetPath });
    } else if (current.mode !== entry.mode) {
      modeChangedOnly.push({ ...entry, targetPath });
    }
  }

  const deleted = [];
  for (const [targetPath, current] of existingByPath) {
    if (!desiredByPath.has(targetPath)) {
      deleted.push({ targetPath, mode: current.mode, sha: current.sha });
    }
  }
  deleted.sort((left, right) =>
    left.targetPath < right.targetPath ? -1 : left.targetPath > right.targetPath ? 1 : 0,
  );

  return { added, modified, modeChangedOnly, deleted };
}

async function mapLimit(items, limit, worker) {
  const results = Array.from({ length: items.length });
  let nextIndex = 0;
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()));
  return results;
}

function createGitHubClient({ token, apiUrl = DEFAULT_API_URL, fetchImpl = fetch }) {
  const baseUrl = apiUrl.replace(/\/+$/u, "");
  return async function request(method, path, body, { allowNotFound = false } = {}) {
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "eve-mirror-template",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetchImpl(`${baseUrl}${path}`, init);
    if (allowNotFound && response.status === 404) return null;
    const text = await response.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const message = parsed?.message ?? text.slice(0, 500);
      throw new Error(`GitHub API ${method} ${path} failed (${response.status}): ${message}`);
    }
    return parsed;
  };
}

async function fetchTargetSubtree(gh, targetOwner, targetRepo, baseTreeSha, targetDir) {
  const segments = normalizeDir(targetDir, "targetDir").split("/");
  let currentSha = baseTreeSha;
  for (const segment of segments) {
    const tree = await gh("GET", `/repos/${targetOwner}/${targetRepo}/git/trees/${currentSha}`);
    if (tree.truncated) {
      throw new Error(
        `GitHub returned a truncated tree while walking ${targetDir} (${currentSha}); aborting rather than risking missing deletions.`,
      );
    }
    const match = (tree.tree ?? []).find(
      (entry) => entry.type === "tree" && entry.path === segment,
    );
    if (!match) return [];
    currentSha = match.sha;
  }

  const subtree = await gh(
    "GET",
    `/repos/${targetOwner}/${targetRepo}/git/trees/${currentSha}?recursive=1`,
  );
  if (subtree.truncated) {
    throw new Error(
      `GitHub returned a truncated recursive tree for ${targetDir} (${currentSha}); aborting rather than risking missing deletions.`,
    );
  }
  const prefix = `${segments.join("/")}/`;
  return (subtree.tree ?? [])
    .filter((entry) => entry.type === "blob")
    .map((entry) => ({
      path: `${prefix}${entry.path}`,
      mode: entry.mode,
      type: entry.type,
      sha: entry.sha,
    }));
}

export function buildMirrorText({
  sourceRepo,
  sourceSha,
  sourceDir,
  targetDir,
  baseBranch = "main",
  addedCount,
  modifiedCount,
  deletedCount,
  runUrl,
}) {
  const shortSha = sourceSha.slice(0, 12);
  const title = `chore(templates): mirror ${targetDir} from ${sourceRepo}@${shortSha}`;
  const commitMessage = [
    title,
    "",
    `Mirrored from https://github.com/${sourceRepo}/tree/${sourceSha}/${sourceDir}`,
  ].join("\n");
  const lines = [
    `Automated mirror of \`${sourceDir}\` from [\`${sourceRepo}@${shortSha}\`](https://github.com/${sourceRepo}/commit/${sourceSha}) into \`${targetDir}\`.`,
    "",
    `- Source tree: [\`${sourceRepo}/${sourceDir}\`](https://github.com/${sourceRepo}/tree/${sourceSha}/${sourceDir})`,
    `- Changes vs \`${baseBranch}\`: ${addedCount} added, ${modifiedCount} modified, ${deletedCount} deleted`,
  ];
  if (runUrl) {
    lines.push(`- Workflow run: ${runUrl}`);
  }
  return { title, commitMessage, body: lines.join("\n") };
}

export async function mirrorTemplate({
  repoRoot,
  sourceRepo,
  sourceSha,
  sourceDir,
  targetOwner,
  targetRepo,
  targetDir,
  baseBranch = "main",
  mirrorBranch,
  token,
  apiUrl = DEFAULT_API_URL,
  dryRun = false,
  runUrl = "",
  fetchImpl = fetch,
  readFileImpl = readFileSync,
  localFiles = null,
}) {
  if (!REPO_SEGMENT_RE.test(targetOwner) || !REPO_SEGMENT_RE.test(targetRepo)) {
    throw new Error(`Invalid target repository: ${targetOwner}/${targetRepo}`);
  }
  if (!SHA_RE.test(sourceSha)) {
    throw new Error(`Invalid source commit SHA: ${JSON.stringify(sourceSha)}`);
  }
  const normalizedSourceDir = normalizeDir(sourceDir, "sourceDir");
  const normalizedTargetDir = normalizeDir(targetDir, "targetDir");
  const branch = mirrorBranch || `mirror/${normalizedSourceDir.split("/").at(-1)}`;

  const desired = localFiles ?? collectLocalTemplateFiles(repoRoot, normalizedSourceDir);
  const gh = createGitHubClient({ token, apiUrl, fetchImpl });

  const baseRef = await gh(
    "GET",
    `/repos/${targetOwner}/${targetRepo}/git/ref/heads/${encodeRefPath(baseBranch)}`,
  );
  const baseCommitSha = baseRef.object.sha;
  const baseCommit = await gh(
    "GET",
    `/repos/${targetOwner}/${targetRepo}/git/commits/${baseCommitSha}`,
  );
  const baseTreeSha = baseCommit.tree.sha;

  const existing = await fetchTargetSubtree(
    gh,
    targetOwner,
    targetRepo,
    baseTreeSha,
    normalizedTargetDir,
  );
  const diff = diffTemplateTrees(desired, existing, normalizedTargetDir);
  const totalChanges =
    diff.added.length + diff.modified.length + diff.modeChangedOnly.length + diff.deleted.length;

  const headQuery = encodeURIComponent(`${targetOwner}:${branch}`);
  const baseQuery = encodeURIComponent(baseBranch);
  const openPrs = await gh(
    "GET",
    `/repos/${targetOwner}/${targetRepo}/pulls?state=open&head=${headQuery}&base=${baseQuery}`,
  );
  const existingPr = Array.isArray(openPrs) ? (openPrs[0] ?? null) : null;

  if (totalChanges === 0) {
    if (!dryRun && existingPr) {
      await gh("POST", `/repos/${targetOwner}/${targetRepo}/issues/${existingPr.number}/comments`, {
        body: `Closing: \`${normalizedTargetDir}\` on \`${baseBranch}\` already matches \`${sourceRepo}@${sourceSha.slice(0, 12)}\`.`,
      });
      await gh("PATCH", `/repos/${targetOwner}/${targetRepo}/pulls/${existingPr.number}`, {
        state: "closed",
      });
    }
    return {
      status: "noop",
      closedPrNumber: !dryRun && existingPr ? existingPr.number : null,
      added: 0,
      modified: 0,
      deleted: 0,
    };
  }

  if (dryRun) {
    return {
      status: "dry-run",
      added: diff.added.length,
      modified: diff.modified.length + diff.modeChangedOnly.length,
      deleted: diff.deleted.length,
      paths: {
        added: diff.added.map((entry) => entry.targetPath),
        modified: [...diff.modified, ...diff.modeChangedOnly].map((entry) => entry.targetPath),
        deleted: diff.deleted.map((entry) => entry.targetPath),
      },
    };
  }

  const toUpload = [...diff.added, ...diff.modified];
  const uploaded = await mapLimit(toUpload, BLOB_UPLOAD_CONCURRENCY, async (entry) => {
    const content = readFileImpl(entry.absPath).toString("base64");
    const blob = await gh("POST", `/repos/${targetOwner}/${targetRepo}/git/blobs`, {
      content,
      encoding: "base64",
    });
    return { path: entry.targetPath, mode: entry.mode, type: "blob", sha: blob.sha };
  });

  const treeChanges = [
    ...uploaded,
    ...diff.modeChangedOnly.map((entry) => ({
      path: entry.targetPath,
      mode: entry.mode,
      type: "blob",
      sha: entry.sha,
    })),
    ...diff.deleted.map((entry) => ({
      path: entry.targetPath,
      mode: entry.mode,
      type: "blob",
      sha: null,
    })),
  ];

  const createdTree = await gh("POST", `/repos/${targetOwner}/${targetRepo}/git/trees`, {
    base_tree: baseTreeSha,
    tree: treeChanges,
  });
  const newTreeSha = createdTree.sha;

  const { title, commitMessage, body } = buildMirrorText({
    sourceRepo,
    sourceSha,
    sourceDir: normalizedSourceDir,
    targetDir: normalizedTargetDir,
    baseBranch,
    addedCount: diff.added.length,
    modifiedCount: diff.modified.length + diff.modeChangedOnly.length,
    deletedCount: diff.deleted.length,
    runUrl,
  });

  if (existingPr) {
    const prHeadCommit = await gh(
      "GET",
      `/repos/${targetOwner}/${targetRepo}/git/commits/${existingPr.head.sha}`,
    );
    const sameTree = prHeadCommit.tree?.sha === newTreeSha;
    const sameParent =
      Array.isArray(prHeadCommit.parents) &&
      prHeadCommit.parents.length === 1 &&
      prHeadCommit.parents[0]?.sha === baseCommitSha;
    if (sameTree && sameParent) {
      return {
        status: "up-to-date",
        prNumber: existingPr.number,
        prUrl: existingPr.html_url,
        commitSha: existingPr.head.sha,
        added: diff.added.length,
        modified: diff.modified.length + diff.modeChangedOnly.length,
        deleted: diff.deleted.length,
      };
    }
  }

  // Omit `author` and `committer` so GitHub signs the commit as the App bot.
  const createdCommit = await gh("POST", `/repos/${targetOwner}/${targetRepo}/git/commits`, {
    message: commitMessage,
    tree: newTreeSha,
    parents: [baseCommitSha],
  });
  const newCommitSha = createdCommit.sha;

  const existingRef = await gh(
    "GET",
    `/repos/${targetOwner}/${targetRepo}/git/ref/heads/${encodeRefPath(branch)}`,
    undefined,
    { allowNotFound: true },
  );
  if (existingRef) {
    await gh(
      "PATCH",
      `/repos/${targetOwner}/${targetRepo}/git/refs/heads/${encodeRefPath(branch)}`,
      {
        sha: newCommitSha,
        force: true,
      },
    );
  } else {
    await gh("POST", `/repos/${targetOwner}/${targetRepo}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: newCommitSha,
    });
  }

  let pr;
  if (existingPr) {
    pr = await gh("PATCH", `/repos/${targetOwner}/${targetRepo}/pulls/${existingPr.number}`, {
      title,
      body,
    });
  } else {
    pr = await gh("POST", `/repos/${targetOwner}/${targetRepo}/pulls`, {
      title,
      head: branch,
      base: baseBranch,
      body,
    });
  }

  return {
    status: existingPr ? "updated" : "created",
    prNumber: pr.number,
    prUrl: pr.html_url,
    commitSha: newCommitSha,
    added: diff.added.length,
    modified: diff.modified.length + diff.modeChangedOnly.length,
    deleted: diff.deleted.length,
  };
}

export async function runFromEnv(env = process.env, options = {}) {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dirname, "..", "..");
  const target = env.MIRROR_TARGET_REPO ?? "";
  const [targetOwner = "", targetRepo = ""] = target.split("/");
  const sourceRepo = env.MIRROR_SOURCE_REPO ?? env.GITHUB_REPOSITORY ?? "";
  const sourceSha = env.MIRROR_SOURCE_SHA ?? env.GITHUB_SHA ?? "";
  const sourceDir = env.MIRROR_SOURCE_DIR ?? "";
  const targetDir = env.MIRROR_TARGET_DIR ?? "";
  const baseBranch = env.MIRROR_BASE_BRANCH || "main";
  const mirrorBranch = env.MIRROR_BRANCH || "";
  const token = env.MIRROR_GITHUB_TOKEN ?? "";
  const dryRun = env.MIRROR_DRY_RUN === "true";
  const serverUrl = (env.GITHUB_SERVER_URL || "https://github.com").replace(/\/+$/u, "");
  const runUrl =
    env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${serverUrl}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : "";

  if (!dryRun && !token) {
    throw new Error("MIRROR_GITHUB_TOKEN is required unless MIRROR_DRY_RUN=true.");
  }

  return mirrorTemplate({
    repoRoot,
    sourceRepo,
    sourceSha,
    sourceDir,
    targetOwner,
    targetRepo,
    targetDir,
    baseBranch,
    mirrorBranch,
    token,
    apiUrl: env.GITHUB_API_URL || DEFAULT_API_URL,
    dryRun,
    runUrl,
    ...options,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runFromEnv();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
