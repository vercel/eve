// Save release-branch stress artifacts before GitHub retention expires. The zip is
// immutable and byte-identical; metadata.json is the completion marker written last.
import { isMainModule } from "../lib/cli.mjs";
import { prettyJson } from "../lib/reports.mjs";
import {
  github,
  githubPages,
  githubToken,
  MAX_ARCHIVE_BYTES,
  MIRROR_PREFIX,
  sha256,
  reportItem,
  stressOptions,
  openArchive,
  tempDirectory,
} from "./artifacts.mjs";
import { putImmutable, vercelBlobStore } from "./publish.mjs";

const MIRROR_SCHEMA_VERSION = 1;
const ARTIFACT_NAME = "workflow-stress-performance";
const REPORT_PATH = ".artifacts/workflow-stress-report.json";
const EVAL_ARTIFACT = /(^|\/)\.eve\/evals\/[^/]+\/evals\/[^/]+\.json$/;

/** Every unexpired artifact named `name` from runs on `branch`, oldest first. */
async function listArtifacts({ repo, branch, token }) {
  const path = `https://api.github.com/repos/${repo}/actions/artifacts?name=${ARTIFACT_NAME}`;
  const artifacts = await githubPages(
    path,
    token,
    200,
    `${ARTIFACT_NAME} artifacts`,
    (body) => body.artifacts,
  );
  // A fork can name its branch changeset-release/main too; only same-repository runs are release builds.
  return artifacts
    .filter(
      (artifact) =>
        !artifact.expired &&
        artifact.workflow_run?.head_branch === branch &&
        artifact.workflow_run.head_repository_id === artifact.workflow_run.repository_id,
    )
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** Downloads an artifact's archive and checks it against GitHub's digest. */
async function downloadArchive(artifact, token) {
  if (artifact.size_in_bytes > MAX_ARCHIVE_BYTES)
    throw new Error(
      `Artifact ${artifact.id} is ${artifact.size_in_bytes} bytes, over the ${MAX_ARCHIVE_BYTES}-byte cap.`,
    );
  // The signed redirect target is cross-origin, so fetch drops the token there.
  const archive = Buffer.from(
    await (await github(artifact.archive_download_url, token)).arrayBuffer(),
  );
  if (archive.length > MAX_ARCHIVE_BYTES)
    throw new Error(`Artifact ${artifact.id} downloaded ${archive.length} bytes, over the cap.`);
  const digest = sha256(archive);
  if (artifact.digest !== `sha256:${digest}`)
    throw new Error(
      `Artifact ${artifact.id} digest is sha256:${digest}, but GitHub reports ${artifact.digest ?? "no digest"}.`,
    );
  return { archive, sha256: digest };
}

/** The eve version and run identity a stress archive records. */
function inspectArchive(archive) {
  using temp = tempDirectory("eve-stress-");
  const unzip = openArchive(temp.path, archive);
  const names = unzip("-Z1").split("\n").filter(Boolean);
  const read = (name) => JSON.parse(unzip("-p", name));

  if (!names.includes(REPORT_PATH)) throw new Error(`The archive has no ${REPORT_PATH}.`);
  const report = read(REPORT_PATH);
  const versions = new Set(
    names
      .filter((name) => EVAL_ARTIFACT.test(name))
      .map((name) => read(name)?.result?.runtimeIdentity?.eveVersion)
      .filter((version) => typeof version === "string"),
  );
  if (versions.size !== 1)
    throw new Error(`Expected one eve version across the eval artifacts, found ${versions.size}.`);
  return {
    eveVersion: [...versions][0],
    attempt: Number(report.metadata?.attempt),
    mergeSha: report.metadata?.sha ?? null,
    reportGeneratedAt: report.generatedAt ?? null,
  };
}

function metadataFor({ repo, artifact, sha256, archive, inspected }) {
  return {
    schema_version: MIRROR_SCHEMA_VERSION,
    source: "github-actions-artifact",
    repository: repo,
    eve_version: inspected.eveVersion,
    artifact: {
      id: artifact.id,
      name: artifact.name,
      sha256,
      size_bytes: archive.length,
      created_at: artifact.created_at,
      expires_at: artifact.expires_at,
    },
    workflow_run: {
      id: artifact.workflow_run.id,
      attempt: Number.isInteger(inspected.attempt) ? inspected.attempt : null,
      head_branch: artifact.workflow_run.head_branch,
      head_sha: artifact.workflow_run.head_sha,
      // The pull_request merge ref the run checked out.
      merge_sha: inspected.mergeSha,
    },
    report_generated_at: inspected.reportGeneratedAt,
    files: { archive: "artifact.zip" },
  };
}

if (isMainModule(import.meta.url)) {
  const { dryRun, repo, branch } = stressOptions();
  const token = githubToken();
  let store;
  if (!dryRun) {
    const blobToken = process.env.EVE_BENCHMARK_BLOB_READ_WRITE_TOKEN;
    if (!blobToken)
      throw new Error(
        "EVE_BENCHMARK_BLOB_READ_WRITE_TOKEN is required to mirror; pass --dry-run to only inspect.",
      );
    store = await vercelBlobStore(blobToken);
  }

  const artifacts = await listArtifacts({ repo, branch, token });
  console.error(`Found ${artifacts.length} unexpired ${ARTIFACT_NAME} artifacts on ${branch}.`);
  const counts = { mirrored: 0, skipped: 0, failed: 0 };
  for (const artifact of artifacts) {
    const prefix = `${MIRROR_PREFIX}/${artifact.workflow_run.id}/${artifact.id}`;
    const label = `${artifact.created_at} run ${artifact.workflow_run.id} artifact ${artifact.id}`;
    await reportItem(counts, label, async () => {
      if (store !== undefined && (await store.read(`${prefix}/metadata.json`)) !== null)
        return ["skipped", "already mirrored"];
      const { archive, sha256 } = await downloadArchive(artifact, token);
      const inspected = inspectArchive(archive);
      const metadata = metadataFor({ repo, artifact, sha256, archive, inspected });
      if (store !== undefined) {
        await putImmutable(store, `${prefix}/artifact.zip`, archive, "application/zip");
        await putImmutable(
          store,
          `${prefix}/metadata.json`,
          Buffer.from(prettyJson(metadata)),
          "application/json",
        );
      }
      return [
        "mirrored",
        `${dryRun ? "would mirror" : "mirrored"} eve ${metadata.eve_version} (${archive.length} bytes)`,
      ];
    });
  }
  console.error(
    `${dryRun ? "Would mirror" : "Mirrored"} ${counts.mirrored}, skipped ${counts.skipped}, failed ${counts.failed}.`,
  );
  if (counts.failed > 0) process.exitCode = 1;
}
