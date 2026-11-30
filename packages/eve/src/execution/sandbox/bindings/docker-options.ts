import { createHash } from "node:crypto";

import { DEFAULT_EVE_SANDBOX_IMAGE } from "#execution/sandbox/bindings/eve-image.js";
import type {
  DockerSandboxEnvironmentOptions,
  DockerSandboxPullPolicy,
} from "#public/sandbox/docker-sandbox.js";

export const DEFAULT_DOCKER_SANDBOX_IMAGE = DEFAULT_EVE_SANDBOX_IMAGE;

export interface ResolvedDockerSandboxOptions {
  readonly cpus?: number;
  readonly env: Readonly<Record<string, string>>;
  readonly image: string;
  readonly memory?: string;
  readonly pidsLimit?: number;
  readonly pullPolicy: DockerSandboxPullPolicy;
  readonly runtime?: string;
}

export function resolveDockerSandboxOptions(
  options: DockerSandboxEnvironmentOptions = {},
): ResolvedDockerSandboxOptions {
  const resolved: {
    cpus?: number;
    env: Readonly<Record<string, string>>;
    image: string;
    memory?: string;
    pidsLimit?: number;
    pullPolicy: DockerSandboxPullPolicy;
    runtime?: string;
  } = {
    env: options.env ?? {},
    image: options.image ?? DEFAULT_DOCKER_SANDBOX_IMAGE,
    pullPolicy: options.pullPolicy ?? "if-not-present",
  };
  if (options.cpus !== undefined) resolved.cpus = options.cpus;
  if (options.memory !== undefined) resolved.memory = options.memory;
  if (options.pidsLimit !== undefined) resolved.pidsLimit = options.pidsLimit;
  if (options.runtime !== undefined) resolved.runtime = options.runtime;
  return resolved;
}

export function createDockerSandboxOptionsHash(options: ResolvedDockerSandboxOptions): string {
  return createHash("sha256")
    .update(JSON.stringify(dockerOptionsForHash(options)))
    .digest("hex")
    .slice(0, 20);
}

interface DockerTemplateOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly image: string;
  readonly pullPolicy: DockerSandboxPullPolicy;
}

function dockerOptionsForHash(options: ResolvedDockerSandboxOptions): DockerTemplateOptions {
  return {
    env: sortStringRecord(options.env),
    image: options.image,
    pullPolicy: options.pullPolicy,
  };
}

function sortStringRecord(
  record: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}
