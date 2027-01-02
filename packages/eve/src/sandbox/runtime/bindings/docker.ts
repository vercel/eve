import { randomUUID } from "node:crypto";

import {
  assertDockerDaemonAvailable,
  createDockerCli,
  type DockerCli,
} from "#sandbox/runtime/bindings/docker-cli.js";
import {
  createDockerConnection,
  type DockerSandboxExtensions,
} from "#sandbox/runtime/bindings/docker-connection.js";
import {
  copyDockerResources,
  DOCKER_RESOURCES_MOUNT_PATH,
  removeDockerResources,
  runDockerBaseSetup,
  startDockerContainer,
} from "#sandbox/runtime/bindings/docker-container.js";
import { assertDockerNetworkPolicy } from "#sandbox/runtime/bindings/docker-network.js";
import {
  createDockerSandboxOptionsHash,
  resolveDockerSandboxOptions,
} from "#sandbox/runtime/bindings/docker-options.js";
import {
  commitDockerTemplateImage,
  dockerImageExists,
  dockerTemplateImageReference,
  ensureDockerBaseImage,
  resolveDockerTemplateMarkerPath,
  touchDockerTemplateMarker,
} from "#sandbox/runtime/bindings/docker-templates.js";
import { expectDockerSuccess } from "#sandbox/runtime/bindings/docker-utils.js";
import {
  buildSandboxDockerfile,
  dockerfileImageReference,
  materializeSandboxDockerfile,
} from "#sandbox/runtime/dockerfile.js";
import { createSandboxProviderIdentity } from "#sandbox/runtime/provider-identity.js";
import type {
  DockerSandboxEnvironmentOptions,
  DockerSandboxRuntimeOptions,
} from "#sandbox/contracts/docker-sandbox.js";
import {
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
  type SandboxJson,
  type SandboxProviderImplementation,
  type SandboxSessionContext,
} from "#sandbox/contracts/provider.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import {
  invalidPreparedSandboxArtifactError,
  invalidSandboxSessionStateError,
} from "#shared/sandbox-recorded-data-error.js";

export {
  DOCKER_TEMPLATE_IMAGE_REPOSITORY,
  pruneDockerSandboxTemplates,
} from "#sandbox/runtime/bindings/docker-templates.js";

export const DOCKER_PROVIDER_NAME = "docker";

const templatePreparations = new Map<string, Promise<void>>();

type DockerSandboxPreparedArtifact = {
  readonly imageReference: string;
};
type DockerSandboxSessionState = {
  readonly containerName: string;
  readonly version: 2;
};

export type DockerSandboxProviderOptions = Omit<DockerSandboxEnvironmentOptions, "prepare">;

export function createDockerSandboxProvider(
  createOptions: DockerSandboxProviderOptions,
  dockerCli?: DockerCli,
): SandboxProviderImplementation<
  DockerSandboxRuntimeOptions,
  DockerSandboxPreparedArtifact,
  DockerSandboxSessionState,
  DockerSandboxExtensions
> {
  const cli = dockerCli ?? createDockerCli();
  const options = resolveDockerSandboxOptions(createOptions);
  const optionsHash = createDockerSandboxOptionsHash(options);
  let daemonCheck: Promise<void> | undefined;

  function ensureDaemon(): Promise<void> {
    daemonCheck ??= assertDockerDaemonAvailable(cli).catch((error: unknown) => {
      daemonCheck = undefined;
      throw error;
    });
    return daemonCheck;
  }

  async function inspectContainerRunning(containerName: string): Promise<boolean | undefined> {
    const inspect = await cli.run([
      "container",
      "inspect",
      "--format",
      "{{.State.Running}}",
      containerName,
    ]);
    if (inspect.exitCode === 0) return inspect.stdout.trim() === "true";
    if (/no such (?:container|object)/iu.test(inspect.stderr)) return undefined;
    daemonCheck = undefined;
    expectDockerSuccess(inspect, `inspect sandbox session container "${containerName}"`);
    return undefined;
  }

  async function openDockerSession(
    context: SandboxSessionContext,
    openOptions: Readonly<DockerSandboxRuntimeOptions> | undefined,
    artifactValue: SandboxJson,
    containerName: string,
    createIfMissing: boolean,
  ): Promise<SandboxConnection<DockerSandboxExtensions>> {
    await ensureDaemon();
    let running = await inspectContainerRunning(containerName);
    let initialNetworkPolicy: DockerSandboxRuntimeOptions["networkPolicy"];
    if (running === undefined) {
      if (!createIfMissing) {
        throw new SandboxSessionGoneError(
          `Docker sandbox session container "${containerName}" no longer exists.`,
        );
      }
      const artifact = requirePreparedDockerArtifact(artifactValue);
      if (!(await dockerImageExists(cli, artifact.imageReference))) {
        throw new SandboxTemplateNotProvisionedError({
          providerName: DOCKER_PROVIDER_NAME,
          reason:
            "The Docker daemon has no image with that name: it was removed, for example by `docker image prune -a`, or the build used another Docker daemon.",
          templateKey: artifact.imageReference,
        });
      }
      try {
        const requestedPolicy = openOptions?.networkPolicy ?? "allow-all";
        await startDockerContainer({
          cli,
          containerName,
          image: artifact.imageReference,
          initialNetworkPolicy: requestedPolicy,
          options,
          role: "session",
          tags: {
            agent: context.session.id,
            sessionId: context.session.id,
          },
        });
        initialNetworkPolicy = requestedPolicy;
        running = true;
      } catch (error) {
        running = /is already in use/u.test(toErrorMessage(error))
          ? await inspectContainerRunning(containerName)
          : undefined;
        if (running === undefined) throw error;
      }
    }
    if (!running) {
      expectDockerSuccess(
        await cli.run(["start", containerName]),
        `restart sandbox session container "${containerName}"`,
      );
    }
    return createDockerConnection({
      cli,
      containerIdentity: await resolveDockerHandleIdentity(cli, containerName),
      initialNetworkPolicy,
    });
  }

  return {
    async onSessionEnd(context, state, { signal }) {
      const containerName =
        state != null
          ? requireDockerSessionState(state, context).containerName
          : dockerSessionName(context);
      await ensureDaemon();
      const removed = await cli.run(["rm", "-f", containerName], { signal });
      if (removed.exitCode !== 0 && !/no such container/iu.test(removed.stderr)) {
        expectDockerSuccess(removed, `delete sandbox session container "${containerName}"`);
      }
    },
    async onSessionIdle(context, state, { signal }) {
      const containerName =
        state != null
          ? requireDockerSessionState(state, context).containerName
          : dockerSessionName(context);
      await ensureDaemon();
      const stopped = await cli.run(["stop", "-t", "0", containerName], { signal });
      if (stopped.exitCode !== 0 && !/no such container/iu.test(stopped.stderr)) {
        expectDockerSuccess(stopped, `stop idle sandbox session container "${containerName}"`);
      }
    },
    async prepare(context) {
      context.log("checking Docker daemon");
      await ensureDaemon();
      const dockerfile = await materializeSandboxDockerfile({
        files: context.files,
        storagePath: context.storagePath,
      });
      const templateKey = context
        .templateKey({ dockerfile: dockerfile?.contentHash, optionsHash, version: 2 })
        .slice(0, 24);
      const templateReferenceInput = { optionsHash, templateKey };
      const imageReference = dockerTemplateImageReference(templateReferenceInput);
      const markerPath = resolveDockerTemplateMarkerPath(
        context.storagePath,
        templateReferenceInput,
      );

      const existingPreparation = templatePreparations.get(imageReference);
      if (existingPreparation !== undefined) {
        await existingPreparation;
        await touchDockerTemplateMarker(markerPath, imageReference);
        return { imageReference };
      }

      const preparation = (async () => {
        context.log(`checking cached template image "${imageReference}"`);
        if (await dockerImageExists(cli, imageReference)) {
          context.log("reusing cached template image");
          return;
        }

        const resourcesPath = await context.resourcesDirectory();
        let baseImage = options.image;
        if (dockerfile === undefined) {
          context.log(`checking base image "${options.image}"`);
          await ensureDockerBaseImage(cli, options);
        } else {
          baseImage = dockerfileImageReference({
            dockerfile,
            templateKey,
          });
          context.log(`building sandbox Dockerfile "${dockerfile.path}"`);
          await buildSandboxDockerfile({
            cli,
            dockerfile,
            imageReference: baseImage,
          });
        }

        const buildContainerName = `${templateKey}-build-${randomUUID().slice(0, 8)}`;
        context.log("starting template build container");
        await startDockerContainer({
          cli,
          containerName: buildContainerName,
          image: baseImage,
          initialNetworkPolicy: "allow-all",
          options,
          role: "template-build",
        });

        try {
          const buildContainerIdentity = await resolveDockerHandleIdentity(cli, buildContainerName);
          context.log("preparing base runtime inside container");
          await runDockerBaseSetup(cli, buildContainerIdentity);
          if (resourcesPath !== undefined) {
            context.log("copying resources into container");
            await copyDockerResources(cli, buildContainerIdentity, resourcesPath);
          }
          await context.populate(
            createDockerConnection({
              cli,
              containerIdentity: buildContainerIdentity,
              initialNetworkPolicy: "allow-all",
            }),
            resourcesPath === undefined ? undefined : { mountedAt: DOCKER_RESOURCES_MOUNT_PATH },
          );
          if (resourcesPath !== undefined) {
            await removeDockerResources(cli, buildContainerIdentity);
          }

          context.log("stopping template build container");
          expectDockerSuccess(
            await cli.run(["stop", "-t", "0", buildContainerIdentity]),
            `stop template build container "${buildContainerName}"`,
          );
          context.log(`committing template image "${imageReference}"`);
          const commit = await commitDockerTemplateImage({
            cli,
            containerIdentity: buildContainerIdentity,
            imageReference,
            templateKey,
          });
          if (commit === "reused") {
            context.log("reusing concurrently published template image");
          }
        } finally {
          await cli.run(["rm", "-f", buildContainerName]).catch(() => {});
          if (dockerfile !== undefined) {
            await cli.run(["rmi", baseImage]).catch(() => {});
          }
        }
      })().finally(() => {
        templatePreparations.delete(imageReference);
      });
      templatePreparations.set(imageReference, preparation);
      await preparation;
      await touchDockerTemplateMarker(markerPath, imageReference);

      return { imageReference };
    },
    async resume(context, artifactValue, stateValue) {
      const state = requireDockerSessionState(stateValue, context);
      return await openDockerSession(context, undefined, artifactValue, state.containerName, false);
    },
    async start(context, openOptions, artifactValue) {
      if (openOptions?.networkPolicy !== undefined) {
        assertDockerNetworkPolicy(openOptions.networkPolicy);
      }
      const containerName = dockerSessionName(context);
      return {
        connection: await openDockerSession(
          context,
          openOptions,
          artifactValue,
          containerName,
          true,
        ),
        state: { containerName, version: 2 },
      };
    },
  };
}

function dockerSessionName(context: SandboxSessionContext): string {
  return `eve-sbx-${createSandboxProviderIdentity({
    namespace: context.storagePath,
    sessionId: context.session.id,
    version: 2,
  }).slice(0, 32)}`;
}

function requirePreparedDockerArtifact(artifact: SandboxJson): DockerSandboxPreparedArtifact {
  if (!isObject(artifact) || typeof artifact.imageReference !== "string") {
    throw invalidPreparedSandboxArtifactError("Docker sandbox");
  }
  return { imageReference: artifact.imageReference };
}

function requireDockerSessionState(
  state: SandboxJson,
  context: SandboxSessionContext,
): DockerSandboxSessionState {
  const expected = dockerSessionName(context);
  if (
    !isObject(state) ||
    state.version !== 2 ||
    typeof state.containerName !== "string" ||
    state.containerName.startsWith("-") ||
    state.containerName !== expected
  ) {
    throw invalidSandboxSessionStateError("Docker sandbox");
  }
  return { containerName: state.containerName, version: 2 };
}

async function resolveDockerHandleIdentity(cli: DockerCli, containerName: string): Promise<string> {
  const result = await cli.run(["container", "inspect", "--format", "{{.Id}}", containerName]);
  expectDockerSuccess(result, `resolve sandbox container identity for "${containerName}"`);
  const identity = result.stdout.trim();
  if (identity.length === 0) {
    throw new Error(`Docker returned an empty identity for sandbox container "${containerName}".`);
  }
  return identity;
}
