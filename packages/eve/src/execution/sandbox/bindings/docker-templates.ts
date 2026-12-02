import { type Dirent } from "node:fs";
import { mkdir, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { type DockerCli, createDockerCli } from "#execution/sandbox/bindings/docker-cli.js";
import { DOCKER_SANDBOX_LABEL } from "#execution/sandbox/bindings/docker-container.js";
import type { ResolvedDockerSandboxOptions } from "#execution/sandbox/bindings/docker-options.js";
import { expectDockerSuccess } from "#execution/sandbox/bindings/docker-utils.js";
import {
  LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS,
  LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT,
  selectStaleTemplateEntries,
} from "#execution/sandbox/bindings/local-template-prune.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";

export const DOCKER_TEMPLATE_IMAGE_REPOSITORY = "eve-sandbox-template";

export async function pruneDockerSandboxTemplates(input: {
  readonly appRoot: string;
  readonly dockerCli?: DockerCli;
  readonly now?: number;
  readonly recentWindowMs?: number;
  readonly retainCount?: number;
}): Promise<void> {
  const cli = input.dockerCli ?? createDockerCli();
  const markersDirectory = resolveDockerTemplateMarkersDirectory(
    resolveSandboxCacheDirectory(input.appRoot),
  );

  let entries: Dirent<string>[];
  try {
    entries = await readdir(markersDirectory, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }

  const markers = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(markersDirectory, entry.name);
        return {
          imageTag: entry.name,
          mtimeMs: (await stat(path)).mtimeMs,
          path,
        };
      }),
  );

  const stale = selectStaleTemplateEntries(markers, {
    now: input.now ?? Date.now(),
    recentWindowMs: input.recentWindowMs ?? LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS,
    retainCount: input.retainCount ?? LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT,
  });

  for (const marker of stale) {
    const result = await cli.run(["rmi", dockerTemplateImageReferenceFromTag(marker.imageTag)]);
    const missing = result.exitCode !== 0 && /no such image/i.test(result.stderr);
    if (result.exitCode === 0 || missing) {
      await rm(marker.path, { force: true });
    }
  }
}

export function dockerTemplateImageReference(input: {
  readonly optionsHash: string;
  readonly templateKey: string;
}): string {
  return dockerTemplateImageReferenceFromTag(dockerTemplateImageTag(input));
}

function dockerTemplateImageReferenceFromTag(imageTag: string): string {
  return `${DOCKER_TEMPLATE_IMAGE_REPOSITORY}:${imageTag}`;
}

function dockerTemplateImageTag(input: {
  readonly optionsHash: string;
  readonly templateKey: string;
}): string {
  return `${input.templateKey.toLowerCase()}-${input.optionsHash}`;
}

export function resolveDockerTemplateMarkerPath(
  storagePath: string,
  input: {
    readonly optionsHash: string;
    readonly templateKey: string;
  },
): string {
  return join(resolveDockerTemplateMarkersDirectory(storagePath), dockerTemplateImageTag(input));
}

export async function touchDockerTemplateMarker(
  markerPath: string,
  imageReference: string,
): Promise<void> {
  await mkdir(dirname(markerPath), { recursive: true });
  try {
    const now = new Date();
    await utimes(markerPath, now, now);
  } catch {
    await writeFile(markerPath, `${imageReference}\n`);
  }
}

export async function dockerImageExists(cli: DockerCli, imageReference: string): Promise<boolean> {
  const result = await cli.run(["image", "inspect", "--format", "{{.Id}}", imageReference]);
  return result.exitCode === 0;
}

export async function commitDockerTemplateImage(input: {
  readonly cli: DockerCli;
  readonly containerIdentity: string;
  readonly imageReference: string;
  readonly templateKey: string;
}): Promise<"committed" | "reused"> {
  const result = await input.cli.run([
    "commit",
    "--change",
    `LABEL ${DOCKER_SANDBOX_LABEL}=1`,
    "--change",
    `LABEL ${DOCKER_SANDBOX_LABEL}.role=template`,
    "--change",
    `LABEL ${DOCKER_SANDBOX_LABEL}.template-key=${input.templateKey}`,
    input.containerIdentity,
    input.imageReference,
  ]);
  if (result.exitCode === 0) {
    return "committed";
  }

  let publishedByPeer = false;
  if (/already(?:\s*|-)?exists/iu.test(`${result.stderr}\n${result.stdout}`)) {
    for (const delayMs of [0, 25, 50, 100, 200, 400, 800]) {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (await dockerImageExists(input.cli, input.imageReference)) {
        publishedByPeer = true;
        break;
      }
    }
  }
  if (!publishedByPeer) {
    expectDockerSuccess(result, `commit sandbox template image "${input.imageReference}"`);
  }
  return "reused";
}

const DOCKER_PULL_RETRY_DELAYS_MS = [1_000, 3_000] as const;

const TRANSIENT_DOCKER_PULL_ERROR_RE =
  /(?:\bEOF\b|unexpected EOF|connection reset|TLS handshake timeout|i\/o timeout|timeout awaiting response headers|temporary failure in name resolution|server misbehaving|received unexpected HTTP status: 5\d\d|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|toomanyrequests|429 Too Many Requests)/iu;

export function isTransientDockerPullError(output: string): boolean {
  return TRANSIENT_DOCKER_PULL_ERROR_RE.test(output);
}

async function pullDockerBaseImage(
  cli: DockerCli,
  image: string,
  pullPolicy: ResolvedDockerSandboxOptions["pullPolicy"],
  retryDelaysMs: readonly number[],
): Promise<void> {
  let result = await cli.run(["pull", image]);
  for (const delayMs of retryDelaysMs) {
    if (result.exitCode === 0) return;
    if (!isTransientDockerPullError(`${result.stderr}\n${result.stdout}`)) break;
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (pullPolicy !== "always" && (await dockerImageExists(cli, image))) return;
    result = await cli.run(["pull", image]);
  }
  expectDockerSuccess(result, `pull base image "${image}"`);
}

export async function ensureDockerBaseImage(
  cli: DockerCli,
  options: ResolvedDockerSandboxOptions,
  retryDelaysMs: readonly number[] = DOCKER_PULL_RETRY_DELAYS_MS,
): Promise<void> {
  if (options.pullPolicy === "always") {
    await pullDockerBaseImage(cli, options.image, options.pullPolicy, retryDelaysMs);
    return;
  }

  if (await dockerImageExists(cli, options.image)) {
    return;
  }

  if (options.pullPolicy === "never") {
    throw new Error(
      `The local sandbox base image "${options.image}" is not present locally and ` +
        'pullPolicy is "never". Pull the image manually or relax the pull policy.',
    );
  }

  await pullDockerBaseImage(cli, options.image, options.pullPolicy, retryDelaysMs);
}

function resolveDockerTemplateMarkersDirectory(storagePath: string): string {
  return join(storagePath, "docker", "templates");
}
