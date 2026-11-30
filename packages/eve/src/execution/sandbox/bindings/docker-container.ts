import { buildDockerBaseSetupScript } from "#execution/sandbox/bindings/docker-base-setup.js";
import type { DockerCli } from "#execution/sandbox/bindings/docker-cli.js";
import type { ResolvedDockerSandboxOptions } from "#execution/sandbox/bindings/docker-options.js";
import { expectDockerSuccess } from "#execution/sandbox/bindings/docker-utils.js";
import { withDevelopmentSandboxTags } from "#execution/sandbox/development-run.js";
import type { DockerSandboxNetworkPolicy } from "#public/sandbox/docker-sandbox.js";
import { SANDBOX_AGENT_ENV } from "#public/sandbox/provider.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";

export const DOCKER_SANDBOX_LABEL = "eve.sandbox";

export const DOCKER_RESOURCES_MOUNT_PATH = "/eve/resources";

const DOCKER_KEEPALIVE_ARGS = ["-c", "sleep 2147483647"] as const;

export async function startDockerContainer(input: {
  readonly cli: DockerCli;
  readonly containerName: string;
  readonly image: string;
  readonly initialNetworkPolicy: DockerSandboxNetworkPolicy;
  readonly options: ResolvedDockerSandboxOptions;
  readonly resourcesPath?: string;
  readonly role: "session" | "template-build";
  readonly tags?: Readonly<Record<string, string>>;
}): Promise<void> {
  const args = [
    "run",
    "-d",
    "--name",
    input.containerName,
    "--label",
    `${DOCKER_SANDBOX_LABEL}=1`,
    "--label",
    `${DOCKER_SANDBOX_LABEL}.role=${input.role}`,
  ];

  for (const [key, value] of Object.entries(withDevelopmentSandboxTags(input.tags) ?? {})) {
    args.push("--label", `${DOCKER_SANDBOX_LABEL}.tag.${key}=${value}`);
  }
  for (const [key, value] of Object.entries({ ...SANDBOX_AGENT_ENV, ...input.options.env })) {
    args.push("-e", `${key}=${value}`);
  }
  if (input.options.runtime !== undefined) {
    args.push("--runtime", input.options.runtime);
  }
  if (input.options.memory !== undefined) {
    args.push("--memory", input.options.memory);
  }
  if (input.options.cpus !== undefined) {
    args.push("--cpus", String(input.options.cpus));
  }
  if (input.options.pidsLimit !== undefined) {
    args.push("--pids-limit", String(input.options.pidsLimit));
  }
  if (input.initialNetworkPolicy === "deny-all") {
    args.push("--network", "none");
  }
  if (input.resourcesPath !== undefined) {
    args.push(
      "--mount",
      `type=bind,src=${input.resourcesPath},dst=${DOCKER_RESOURCES_MOUNT_PATH},readonly`,
    );
  }

  args.push(
    "--workdir",
    WORKSPACE_ROOT,
    "--entrypoint",
    "/bin/sh",
    input.image,
    ...DOCKER_KEEPALIVE_ARGS,
  );

  expectDockerSuccess(
    await input.cli.run(args),
    `start sandbox container "${input.containerName}" from "${input.image}"`,
  );
}

export async function runDockerBaseSetup(cli: DockerCli, containerName: string): Promise<void> {
  expectDockerSuccess(
    await cli.run([
      "exec",
      "--user",
      "root",
      containerName,
      "/bin/sh",
      "-c",
      buildDockerBaseSetupScript(),
    ]),
    `prepare base runtime in sandbox container "${containerName}"`,
  );
}

export async function stopDockerContainerIfRunning(
  cli: DockerCli,
  containerName: string,
): Promise<void> {
  await cli.run(["stop", "-t", "0", containerName]).catch(() => {});
}
