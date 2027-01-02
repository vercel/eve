import { buildDockerBaseSetupScript } from "#sandbox/runtime/bindings/docker-base-setup.js";
import type { DockerCli } from "#sandbox/runtime/bindings/docker-cli.js";
import type { ResolvedDockerSandboxOptions } from "#sandbox/runtime/bindings/docker-options.js";
import { expectDockerSuccess } from "#sandbox/runtime/bindings/docker-utils.js";
import { withDevelopmentSandboxTags } from "#sandbox/runtime/development-run.js";
import type { DockerSandboxNetworkPolicy } from "#sandbox/contracts/docker-sandbox.js";
import { SANDBOX_AGENT_ENV } from "#sandbox/contracts/provider.js";
import { WORKSPACE_ROOT } from "#sandbox/workspace-types.js";

export const DOCKER_SANDBOX_LABEL = "eve.sandbox";

export const DOCKER_RESOURCES_MOUNT_PATH = "/eve/resources";

const DOCKER_KEEPALIVE_ARGS = ["-c", "sleep 2147483647"] as const;

export async function startDockerContainer(input: {
  readonly cli: DockerCli;
  readonly containerName: string;
  readonly image: string;
  readonly initialNetworkPolicy: DockerSandboxNetworkPolicy;
  readonly options: ResolvedDockerSandboxOptions;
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
  if (input.initialNetworkPolicy === "deny-all") {
    args.push("--network", "none");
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

export async function copyDockerResources(
  cli: DockerCli,
  containerIdentity: string,
  resourcesPath: string,
): Promise<void> {
  expectDockerSuccess(
    await cli.run([
      "exec",
      "--user",
      "root",
      containerIdentity,
      "/bin/sh",
      "-c",
      `mkdir -p ${DOCKER_RESOURCES_MOUNT_PATH} && chmod a+rx /eve ${DOCKER_RESOURCES_MOUNT_PATH}`,
    ]),
    `create "${DOCKER_RESOURCES_MOUNT_PATH}" in container "${containerIdentity}"`,
  );
  expectDockerSuccess(
    await cli.run([
      "cp",
      `${resourcesPath}/.`,
      `${containerIdentity}:${DOCKER_RESOURCES_MOUNT_PATH}`,
    ]),
    `copy sandbox resources into container "${containerIdentity}"`,
  );
  const defaultUser = await cli.run([
    "exec",
    containerIdentity,
    "/bin/sh",
    "-c",
    'printf "%s:%s" "$(id -u)" "$(id -g)"',
  ]);
  const owner = defaultUser.exitCode === 0 ? defaultUser.stdout.trim() : "";
  if (/^\d+:\d+$/u.test(owner) && owner !== "0:0") {
    expectDockerSuccess(
      await cli.run([
        "exec",
        "--user",
        "root",
        containerIdentity,
        "chown",
        "-Rh",
        owner,
        DOCKER_RESOURCES_MOUNT_PATH,
      ]),
      `set ownership of "${DOCKER_RESOURCES_MOUNT_PATH}" in container "${containerIdentity}"`,
    );
  }
}

export async function removeDockerResources(
  cli: DockerCli,
  containerIdentity: string,
): Promise<void> {
  expectDockerSuccess(
    await cli.run([
      "exec",
      "--user",
      "root",
      containerIdentity,
      "rm",
      "-rf",
      DOCKER_RESOURCES_MOUNT_PATH,
    ]),
    `remove "${DOCKER_RESOURCES_MOUNT_PATH}" from container "${containerIdentity}"`,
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
