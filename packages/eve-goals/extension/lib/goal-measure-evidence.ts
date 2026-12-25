import type { GoalCriterion } from "./goal-progress.ts";
import { GoalInputError } from "./input-error.ts";
import { COLLECT_BUNDLE_SCRIPT, VERIFY_BUNDLE_SCRIPT } from "./goal-evidence-scripts.ts";
import {
  EVIDENCE_TRUNCATION_MARKER,
  MAX_EVIDENCE_BUNDLE_CHARS,
  MAX_EVIDENCE_ITEM_CHARS,
  parseEvidenceSpec,
  type EvidenceManifest,
  type VerifiedEvidenceContent,
} from "./goal-judge-core.ts";
import {
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_GIT_TIMEOUT_MS,
  runGit,
  runWithTimeout,
  type SandboxCommandRunner,
} from "./goal-measure-git.ts";
import { DEFAULT_SHELL_TIMEOUT_MS } from "./goal-tools-core.ts";

const BUNDLE_ROOT = "/tmp/goal-evidence";

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function sanitizeSegment(value: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 48);
  return cleaned || "item";
}

function safeImageExt(path: string): string {
  const match = /\.([a-zA-Z0-9]{1,8})$/.exec(path);
  return match ? `.${match[1]!.toLowerCase()}` : ".bin";
}

export function evidenceBundleDir(
  slug: string,
  experimentId: string,
  headSha: string,
  dispatchSeq: number,
): string {
  return `${BUNDLE_ROOT}/${sanitizeSegment(slug)}/${sanitizeSegment(experimentId)}/${headSha.slice(0, 12)}-d${dispatchSeq}`;
}

export interface CollectedEvidenceItem {
  spec: string;
  file: string;
  filePath: string;
  isBinary: boolean;
  sha256: string;
  bytes: number;
  truncated: boolean;
}

export interface CollectedEvidenceBundle {
  bundleDir: string;
  manifestPath: string;
  manifestSha256: string;
  manifest: EvidenceManifest;
  items: CollectedEvidenceItem[];
}

export interface CollectJudgeEvidenceOptions {
  runner: SandboxCommandRunner;
  cwd?: string;
  slug: string;
  experimentId: string;
  baseSha: string;
  headSha: string;
  dispatchSeq: number;
  judgeCriteria: readonly GoalCriterion[];
  perItemCap?: number;
  bundleCap?: number;
  gitTimeoutMs?: number;
  cmdTimeoutMs?: number;
  cancelGraceMs?: number;
}

async function runNodeScript(
  runner: SandboxCommandRunner,
  cwd: string | undefined,
  script: string,
  args: readonly string[],
  timeoutMs: number,
  cancelGraceMs: number,
  label: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const cmd = `node -e ${shellQuote(script)} -- ${args.map(shellQuote).join(" ")}`;
  return runWithTimeout(runner, cmd, cwd, timeoutMs, label, cancelGraceMs);
}

export async function collectJudgeEvidence(
  options: CollectJudgeEvidenceOptions,
): Promise<CollectedEvidenceBundle> {
  const { runner, cwd } = options;
  const cmdTimeoutMs = options.cmdTimeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  const perItemCap = Math.max(0, options.perItemCap ?? MAX_EVIDENCE_ITEM_CHARS);
  const bundleCap = Math.max(0, options.bundleCap ?? MAX_EVIDENCE_BUNDLE_CHARS);

  const uniqueSpecs: string[] = [];
  const seenSpecs = new Set<string>();
  for (const criterion of options.judgeCriteria) {
    if (criterion.kind !== "judge") continue;
    for (const spec of criterion.evidence ?? []) {
      if (!seenSpecs.has(spec)) {
        seenSpecs.add(spec);
        uniqueSpecs.push(spec);
      }
    }
  }

  const bundleDir = evidenceBundleDir(
    options.slug,
    options.experimentId,
    options.headSha,
    options.dispatchSeq,
  );
  const specs = uniqueSpecs.map((spec, i) => {
    const parsed = parseEvidenceSpec(spec);
    const file =
      parsed.kind === "image" ? `item-${i}${safeImageExt(parsed.path)}` : `item-${i}.txt`;
    return { ...parsed, file };
  });

  const cfgB64 = Buffer.from(
    JSON.stringify({
      bundleDir,
      exp: options.experimentId,
      baseSha: options.baseSha,
      headSha: options.headSha,
      perItemCap,
      bundleCap,
      marker: EVIDENCE_TRUNCATION_MARKER,
      specs,
    }),
    "utf8",
  ).toString("base64");

  const res = await runNodeScript(
    runner,
    cwd,
    COLLECT_BUNDLE_SCRIPT,
    [cfgB64],
    cmdTimeoutMs,
    cancelGraceMs,
    "collect-evidence-bundle",
  );
  if (res.exitCode !== 0) {
    throw new GoalInputError(
      `Failed to collect evidence bundle: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      400,
    );
  }

  const { manifestSha256, manifest } = JSON.parse(res.stdout) as {
    manifestSha256: string;
    manifest: EvidenceManifest;
  };
  const manifestPath = `${bundleDir}/manifest.json`;
  const items: CollectedEvidenceItem[] = manifest.items.map((item) => ({
    ...item,
    filePath: `${bundleDir}/${item.file}`,
  }));

  return {
    bundleDir,
    manifestPath,
    manifestSha256,
    manifest,
    items,
  };
}

export interface VerifyEvidenceBundleOptions {
  runner: SandboxCommandRunner;
  cwd?: string;
  slug: string;
  experimentId: string;
  baseSha: string;
  headSha: string;
  dispatchSeq: number;
  expectedManifestSha256: string;
  gitTimeoutMs?: number;
  cancelGraceMs?: number;
}

export interface VerifiedEvidenceBundle {
  bundleDir: string;
  manifestPath: string;
  manifestSha256: string;
  manifest: EvidenceManifest;
  evidenceContents: Map<string, VerifiedEvidenceContent>;
}

export async function verifyAndReadEvidenceBundle(
  options: VerifyEvidenceBundleOptions,
): Promise<VerifiedEvidenceBundle> {
  const { runner, cwd } = options;
  const gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;

  const status = await runGit(
    runner,
    cwd,
    ["status", "--porcelain"],
    true,
    gitTimeoutMs,
    cancelGraceMs,
  );
  if (status.length > 0) {
    throw new GoalInputError("Refusing to accept judgments: working tree is dirty.", 409);
  }
  const actualHead = (
    await runGit(
      runner,
      cwd,
      ["rev-parse", "--verify", "HEAD^{commit}"],
      true,
      gitTimeoutMs,
      cancelGraceMs,
    )
  ).toLowerCase();
  const resolvedExpectedHead = (
    await runGit(
      runner,
      cwd,
      ["rev-parse", "--verify", `${options.headSha}^{commit}`],
      true,
      gitTimeoutMs,
      cancelGraceMs,
    )
  ).toLowerCase();
  if (actualHead !== resolvedExpectedHead) {
    throw new GoalInputError(
      `Refusing to accept judgments: HEAD moved to ${actualHead}, expected ${resolvedExpectedHead} (manifest mismatch).`,
      409,
    );
  }

  const bundleDir = evidenceBundleDir(
    options.slug,
    options.experimentId,
    resolvedExpectedHead,
    options.dispatchSeq,
  );
  const res = await runNodeScript(
    runner,
    cwd,
    VERIFY_BUNDLE_SCRIPT,
    [bundleDir],
    gitTimeoutMs,
    cancelGraceMs,
    "verify-evidence-bundle",
  );
  if (res.exitCode !== 0) {
    throw new GoalInputError(
      `Failed to verify evidence bundle: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
      409,
    );
  }

  const parsed = JSON.parse(res.stdout) as
    | { ok: false; reason: string }
    | {
        ok: true;
        manifestSha256: string;
        manifest: EvidenceManifest;
        items: Array<{
          spec: string;
          file: string;
          isBinary: boolean;
          expectedSha256: string;
          actualSha256: string;
          text?: string;
        }>;
      };

  if (!parsed.ok) {
    throw new GoalInputError(`Evidence manifest verification failed: ${parsed.reason}`, 409);
  }
  if (parsed.manifestSha256 !== options.expectedManifestSha256) {
    throw new GoalInputError(
      `Evidence manifest hash mismatch: expected ${options.expectedManifestSha256}, got ${parsed.manifestSha256}.`,
      409,
    );
  }
  if (
    parsed.manifest.exp !== options.experimentId ||
    parsed.manifest.head.toLowerCase() !== resolvedExpectedHead
  ) {
    throw new GoalInputError(
      `Evidence manifest does not match experiment "${options.experimentId}" at head "${resolvedExpectedHead}".`,
      409,
    );
  }

  const evidenceContents = new Map<string, VerifiedEvidenceContent>();
  for (const item of parsed.items) {
    if (item.actualSha256 !== item.expectedSha256) {
      throw new GoalInputError(
        `Evidence file "${item.file}" hash mismatch (edited after collection): expected ${item.expectedSha256}, got ${item.actualSha256}.`,
        409,
      );
    }
    const evidenceContent: VerifiedEvidenceContent = { isBinary: item.isBinary };
    if (!item.isBinary) {
      evidenceContent.text = item.text ?? "";
    }
    evidenceContents.set(item.spec, evidenceContent);
  }

  return {
    bundleDir,
    manifestPath: `${bundleDir}/manifest.json`,
    manifestSha256: parsed.manifestSha256,
    manifest: parsed.manifest,
    evidenceContents,
  };
}
