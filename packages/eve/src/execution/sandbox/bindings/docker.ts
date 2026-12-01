import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { dirname as posixDirname } from "node:path/posix";

import {
  assertDockerDaemonAvailable,
  createDockerCli,
  DockerUnavailableError,
  type DockerCli,
  type DockerCommandResult,
} from "#execution/sandbox/bindings/docker-cli.js";
import { DEFAULT_EVE_SANDBOX_IMAGE } from "#execution/sandbox/bindings/eve-image.js";
import {
  EVE_DEVELOPMENT_SANDBOX_RUN_ID_TAG,
  withDevelopmentSandboxTags,
} from "#execution/sandbox/development-run.js";
import {
  createSandboxProviderIdentity,
  LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS,
  LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT,
  pathExists,
  publishDirectoryAtomically,
  scanTemplateDirectory,
  selectStaleTemplateEntries,
} from "#execution/sandbox/transport-node.js";
import {
  BASE_RUNTIME_SETUP_SCRIPT,
  completedProcess,
  createTransportConnection,
} from "#execution/sandbox/transport.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import type { DockerSandboxSession } from "#public/sandbox/docker.js";
import type {
  DockerSandboxEnvironmentOptions,
  DockerSandboxNetworkPolicy,
  DockerSandboxPullPolicy,
  DockerSandboxRuntimeOptions,
} from "#public/sandbox/docker-sandbox.js";
import {
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
  type SandboxJson,
  type SandboxPrepareContext,
  type SandboxProviderImplementation,
  type SandboxSessionContext,
} from "#public/sandbox/provider.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";
import { toErrorMessage } from "#shared/errors.js";
import { isErrnoCode, isObject } from "#shared/guards.js";
import type { SandboxNetworkPolicy } from "#shared/sandbox-network-policy.js";
import {
  invalidPreparedSandboxArtifactError,
  invalidSandboxSessionStateError,
} from "#shared/sandbox-recorded-data-error.js";
import { shellQuote } from "#shared/shell-quote.js";

export const DOCKER_PROVIDER_NAME = "docker";
export const DOCKER_TEMPLATE_IMAGE_REPOSITORY = "eve-sandbox-template";
export const DEFAULT_DOCKER_SANDBOX_IMAGE = DEFAULT_EVE_SANDBOX_IMAGE;

const LABEL = "eve.sandbox";
const RESOURCES_MOUNT = "/eve/resources";
const PULL_RETRY_MS = [1_000, 3_000] as const;
const TRANSIENT_PULL_RE =
  /(?:\bEOF\b|unexpected EOF|connection reset|TLS handshake timeout|i\/o timeout|timeout awaiting response headers|temporary failure in name resolution|server misbehaving|received unexpected HTTP status: 5\d\d|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|toomanyrequests|429 Too Many Requests)/iu;
const KILL_TREE_SH =
  't="$(cat "$1" 2>/dev/null)" || exit 0; [ -n "$t" ] || exit 0\n' +
  'kill_tree() { local p="$1" d l pp; for d in /proc/[0-9]*; do pp=""; while IFS= read -r l; do case "$l" in PPid:*) pp="${l#PPid:}"; pp="${pp//[^0-9]/}"; break ;; esac; done < "$d/status" 2>/dev/null; [ "$pp" = "$p" ] && kill_tree "${d#/proc/}"; done; kill -9 "$p" 2>/dev/null; }\n' +
  'kill_tree "$t"; rm -f "$1"; exit 0';

const templatePreparations = new Map<string, Promise<void>>();

export type DockerSandboxExtensions = Pick<DockerSandboxSession, "setNetworkPolicy">;
export type DockerSandboxProviderOptions = Omit<DockerSandboxEnvironmentOptions, "prepare">;
export interface ResolvedDockerSandboxOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly image: string;
  readonly pullPolicy: DockerSandboxPullPolicy;
}

export const dockerTemplateImageReference = (i: { optionsHash: string; templateKey: string }) =>
  `${DOCKER_TEMPLATE_IMAGE_REPOSITORY}:${i.templateKey.toLowerCase()}-${i.optionsHash}`;

export const resolveDockerSandboxOptions = (
  o: DockerSandboxEnvironmentOptions = {},
): ResolvedDockerSandboxOptions => ({
  env: o.env ?? {},
  image: o.image ?? DEFAULT_DOCKER_SANDBOX_IMAGE,
  pullPolicy: o.pullPolicy ?? "if-not-present",
});

export function createDockerSandboxOptionsHash(o: ResolvedDockerSandboxOptions): string {
  const env = Object.fromEntries(Object.entries(o.env).sort(([a], [b]) => a.localeCompare(b)));
  return createHash("sha256")
    .update(JSON.stringify({ env, image: o.image, pullPolicy: o.pullPolicy }))
    .digest("hex")
    .slice(0, 20);
}

export const isTransientDockerPullError = (output: string): boolean =>
  TRANSIENT_PULL_RE.test(output);

export async function ensureDockerBaseImage(
  cli: DockerCli,
  options: ResolvedDockerSandboxOptions,
  retryDelaysMs: readonly number[] = PULL_RETRY_MS,
): Promise<void> {
  const exists = async () =>
    (await cli.run(["image", "inspect", "--format", "{{.Id}}", options.image])).exitCode === 0;
  if (options.pullPolicy !== "always" && (await exists())) return;
  if (options.pullPolicy === "never") {
    throw new Error(
      `The local sandbox base image "${options.image}" is not present locally and pullPolicy is "never". Pull the image manually or relax the pull policy.`,
    );
  }
  let res = await cli.run(["pull", options.image]);
  for (const ms of retryDelaysMs) {
    if (res.exitCode === 0 || !isTransientDockerPullError(`${res.stderr}\n${res.stdout}`)) break;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    if (options.pullPolicy !== "always" && (await exists())) return;
    res = await cli.run(["pull", options.image]);
  }
  expectOk(res, `pull base image "${options.image}"`);
}

export async function pruneDockerSandboxTemplates(input: {
  readonly appRoot: string;
  readonly dockerCli?: DockerCli;
  readonly now?: number;
  readonly recentWindowMs?: number;
  readonly retainCount?: number;
}): Promise<void> {
  const cli = input.dockerCli ?? createDockerCli();
  const markers = await scanTemplateDirectory(
    join(resolveSandboxCacheDirectory(input.appRoot), "docker", "templates"),
    "file",
  );
  const stale = selectStaleTemplateEntries(markers, {
    now: input.now ?? Date.now(),
    recentWindowMs: input.recentWindowMs ?? LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS,
    retainCount: input.retainCount ?? LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT,
  });
  for (const m of stale) {
    const res = await cli.run(["rmi", `${DOCKER_TEMPLATE_IMAGE_REPOSITORY}:${m.name}`]);
    if (res.exitCode === 0 || /no such image/i.test(res.stderr)) await rm(m.path, { force: true });
  }
}

export async function stopDevelopmentSandboxResources(input: {
  readonly devRunId: string;
  readonly log?: (message: string) => void;
}): Promise<void> {
  try {
    const cli = createDockerCli();
    const res = await cli
      .run([
        "ps",
        "-q",
        "--filter",
        `label=${LABEL}=1`,
        "--filter",
        `label=${LABEL}.tag.${EVE_DEVELOPMENT_SANDBOX_RUN_ID_TAG}=${input.devRunId}`,
      ])
      .catch((err: unknown) => {
        if (err instanceof DockerUnavailableError) return undefined;
        throw err;
      });
    if (!res || res.exitCode !== 0) return;
    const ids = res.stdout.trim().split(/\s+/u).filter(Boolean);
    await Promise.all(ids.map((id) => cli.run(["stop", "-t", "0", id]).catch(() => {})));
  } catch (error) {
    input.log?.(`failed to stop development sandbox resources: ${toErrorMessage(error)}`);
  }
}

export function createDockerSandboxProvider(
  createOptions: DockerSandboxProviderOptions,
  dockerCli?: DockerCli,
): SandboxProviderImplementation<
  DockerSandboxRuntimeOptions,
  { readonly imageReference: string },
  { readonly containerName: string; readonly version: 2 },
  DockerSandboxExtensions
> {
  const cli = dockerCli ?? createDockerCli();
  const options = resolveDockerSandboxOptions(createOptions);
  const optionsHash = createDockerSandboxOptionsHash(options);
  let daemonCheck: Promise<void> | undefined;

  const ensureDaemon = () =>
    (daemonCheck ??= assertDockerDaemonAvailable(cli).catch((err: unknown) => {
      daemonCheck = undefined;
      throw err;
    }));
  const imageExists = async (ref: string) =>
    (await cli.run(["image", "inspect", "--format", "{{.Id}}", ref])).exitCode === 0;
  const sessionName = (ctx: SandboxSessionContext) =>
    `eve-sbx-${createSandboxProviderIdentity({
      namespace: ctx.storagePath,
      sessionId: ctx.session.id,
      version: 2,
    }).slice(0, 32)}`;

  const resolveId = async (name: string) => {
    const res = await cli.run(["container", "inspect", "--format", "{{.Id}}", name]);
    expectOk(res, `resolve sandbox container identity for "${name}"`);
    const id = res.stdout.trim();
    if (!id) throw new Error(`Docker returned an empty identity for sandbox container "${name}".`);
    return id;
  };

  const inspectRunning = async (name: string): Promise<boolean | undefined> => {
    const res = await cli.run(["container", "inspect", "--format", "{{.State.Running}}", name]);
    if (res.exitCode === 0) return res.stdout.trim() === "true";
    if (/no such (?:container|object)/iu.test(res.stderr)) return undefined;
    daemonCheck = undefined;
    expectOk(res, `inspect sandbox session container "${name}"`);
    return undefined;
  };

  const startContainer = async (
    name: string,
    image: string,
    role: "session" | "template-build",
    networkPolicy: DockerSandboxNetworkPolicy,
    extra: { resourcesPath?: string; tags?: Readonly<Record<string, string>> } = {},
  ) => {
    const cmd = [
      "run",
      "-d",
      "--name",
      name,
      "--label",
      `${LABEL}=1`,
      "--label",
      `${LABEL}.role=${role}`,
    ];
    for (const [k, v] of Object.entries(withDevelopmentSandboxTags(extra.tags) ?? {})) {
      cmd.push("--label", `${LABEL}.tag.${k}=${v}`);
    }
    for (const [k, v] of Object.entries({ ...SANDBOX_AGENT_ENV, ...options.env })) {
      cmd.push("-e", `${k}=${v}`);
    }
    if (networkPolicy === "deny-all") cmd.push("--network", "none");
    if (extra.resourcesPath !== undefined) {
      cmd.push("--mount", `type=bind,src=${extra.resourcesPath},dst=${RESOURCES_MOUNT},readonly`);
    }
    cmd.push(
      "--workdir",
      WORKSPACE_ROOT,
      "--entrypoint",
      "/bin/sh",
      image,
      "-c",
      "sleep 2147483647",
    );
    expectOk(await cli.run(cmd), `start sandbox container "${name}" from "${image}"`);
  };

  const runIgnoreMissing = async (
    ctx: SandboxSessionContext,
    state: { readonly containerName: string } | null,
    args: string[],
    action: string,
    signal?: AbortSignal,
  ) => {
    await ensureDaemon();
    const name = state?.containerName ?? sessionName(ctx);
    const res = await cli.run([...args, name], { signal });
    if (res.exitCode !== 0 && !/no such container/iu.test(res.stderr)) {
      expectOk(res, `${action} "${name}"`);
    }
  };

  async function openSession(
    ctx: SandboxSessionContext,
    openOpts: Readonly<DockerSandboxRuntimeOptions> | undefined,
    artifact: SandboxJson,
    name: string,
    createIfMissing: boolean,
  ): Promise<SandboxConnection<DockerSandboxExtensions>> {
    await ensureDaemon();
    let running = await inspectRunning(name);
    if (running === undefined) {
      if (!createIfMissing) {
        throw new SandboxSessionGoneError(
          `Docker sandbox session container "${name}" no longer exists.`,
        );
      }
      if (!isObject(artifact) || typeof artifact.imageReference !== "string") {
        throw invalidPreparedSandboxArtifactError("Docker sandbox");
      }
      if (!(await imageExists(artifact.imageReference))) {
        throw new SandboxTemplateNotProvisionedError({
          providerName: DOCKER_PROVIDER_NAME,
          reason:
            "The Docker daemon has no image with that name: it was removed, for example by `docker image prune -a`, or the build used another Docker daemon.",
          templateKey: artifact.imageReference,
        });
      }
      try {
        await startContainer(
          name,
          artifact.imageReference,
          "session",
          openOpts?.networkPolicy ?? "allow-all",
          {
            tags: { agent: ctx.session.id, sessionId: ctx.session.id },
          },
        );
        running = true;
      } catch (err) {
        running = /is already in use/u.test(toErrorMessage(err))
          ? await inspectRunning(name)
          : undefined;
        if (running === undefined) throw err;
      }
    }
    if (!running)
      expectOk(await cli.run(["start", name]), `restart sandbox session container "${name}"`);
    return createDockerConnection(cli, await resolveId(name));
  }

  return {
    onSessionEnd: (ctx, state, { signal }) =>
      runIgnoreMissing(ctx, state, ["rm", "-f"], "delete sandbox session container", signal),
    onSessionIdle: (ctx, state, { signal }) =>
      runIgnoreMissing(
        ctx,
        state,
        ["stop", "-t", "0"],
        "stop idle sandbox session container",
        signal,
      ),
    async prepare(ctx) {
      ctx.log("checking Docker daemon");
      await ensureDaemon();
      const dockerfile = await materializeDockerfile(ctx.files, ctx.storagePath);
      const templateKey = ctx
        .templateKey({ dockerfile: dockerfile?.contentHash, optionsHash, version: 2 })
        .slice(0, 24);
      const imageTag = `${templateKey.toLowerCase()}-${optionsHash}`;
      const imageReference = `${DOCKER_TEMPLATE_IMAGE_REPOSITORY}:${imageTag}`;
      const markerPath = join(ctx.storagePath, "docker", "templates", imageTag);

      let prep = templatePreparations.get(imageReference);
      if (prep === undefined) {
        prep = (async () => {
          ctx.log(`checking cached template image "${imageReference}"`);
          if (await imageExists(imageReference)) {
            ctx.log("reusing cached template image");
            return;
          }
          const resourcesPath = await ctx.resourcesDirectory();
          let baseImage = options.image;
          if (dockerfile === undefined) {
            ctx.log(`checking base image "${options.image}"`);
            await ensureDockerBaseImage(cli, options);
          } else {
            baseImage = `eve-sandbox-dockerfile:${createHash("sha256")
              .update(`${templateKey}:${dockerfile.contentHash}`)
              .digest("hex")
              .slice(0, 24)}`;
            ctx.log(`building sandbox Dockerfile "${dockerfile.path}"`);
            expectOk(
              await cli.run([
                "build",
                "--file",
                dockerfile.path,
                "--tag",
                baseImage,
                dockerfile.contextPath,
              ]),
              `build sandbox Dockerfile "${dockerfile.path}"`,
            );
          }
          const buildName = `${templateKey}-build-${randomUUID().slice(0, 8)}`;
          ctx.log("starting template build container");
          await startContainer(buildName, baseImage, "template-build", "allow-all", {
            resourcesPath,
          });
          try {
            const buildId = await resolveId(buildName);
            ctx.log("preparing base runtime inside container");
            expectOk(
              await cli.run([
                "exec",
                "--user",
                "root",
                buildId,
                "/bin/sh",
                "-c",
                BASE_RUNTIME_SETUP_SCRIPT,
              ]),
              `prepare base runtime in sandbox container "${buildId}"`,
            );
            await ctx.populate(
              createDockerConnection(cli, buildId),
              resourcesPath === undefined ? undefined : { mountedAt: RESOURCES_MOUNT },
            );
            ctx.log("stopping template build container");
            expectOk(
              await cli.run(["stop", "-t", "0", buildId]),
              `stop template build container "${buildName}"`,
            );
            ctx.log(`committing template image "${imageReference}"`);
            const commit = await cli.run([
              "commit",
              "--change",
              `LABEL ${LABEL}=1`,
              "--change",
              `LABEL ${LABEL}.role=template`,
              "--change",
              `LABEL ${LABEL}.template-key=${templateKey}`,
              buildId,
              imageReference,
            ]);
            if (commit.exitCode !== 0) {
              let reused = false;
              if (/already(?:\s*|-)?exists/iu.test(`${commit.stderr}\n${commit.stdout}`)) {
                for (const ms of [0, 25, 50, 100, 200, 400, 800]) {
                  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
                  if (await imageExists(imageReference)) {
                    reused = true;
                    break;
                  }
                }
              }
              if (reused) ctx.log("reusing concurrently published template image");
              else expectOk(commit, `commit sandbox template image "${imageReference}"`);
            }
          } finally {
            await cli.run(["rm", "-f", buildName]).catch(() => {});
            if (dockerfile !== undefined) await cli.run(["rmi", baseImage]).catch(() => {});
          }
        })().finally(() => {
          templatePreparations.delete(imageReference);
        });
        templatePreparations.set(imageReference, prep);
      }
      await prep;
      await mkdir(dirname(markerPath), { recursive: true });
      const now = new Date();
      await utimes(markerPath, now, now).catch(() => writeFile(markerPath, `${imageReference}\n`));
      return { imageReference };
    },
    async resume(ctx, artifact, state) {
      if (!isObject(state) || state.version !== 2 || typeof state.containerName !== "string") {
        throw invalidSandboxSessionStateError("Docker sandbox");
      }
      return await openSession(ctx, undefined, artifact, state.containerName, false);
    },
    async start(ctx, openOpts, artifact) {
      if (openOpts?.networkPolicy !== undefined) assertDockerNetworkPolicy(openOpts.networkPolicy);
      const containerName = sessionName(ctx);
      return {
        connection: await openSession(ctx, openOpts, artifact, containerName, true),
        state: { containerName, version: 2 },
      };
    },
  };
}

function createDockerConnection(
  cli: DockerCli,
  id: string,
): SandboxConnection<DockerSandboxExtensions> {
  const killTree = (pidFile: string) =>
    cli.run(["exec", id, "bash", "-c", KILL_TREE_SH, "eve-kill-tree", pidFile]).catch(() => {});
  const execPrefix = (cwd: string, env: Readonly<Record<string, string>>, stdin?: boolean) => [
    "exec",
    ...(stdin === true ? ["-i"] : []),
    "-w",
    cwd,
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    id,
  ];
  const wrapPid = (pidFile: string, body: string) =>
    `echo "$$" > ${shellQuote(pidFile)}; ${body}; status=$?; rm -f ${shellQuote(pidFile)}; exit $status`;

  return createTransportConnection({
    extensions: { setNetworkPolicy: (p) => setDockerNetworkPolicy(cli, id, p) },
    async exec(o) {
      if (o.shell === "plain") {
        const base = [
          ...execPrefix(o.workingDirectory, o.env ?? {}),
          "bash",
          "--noprofile",
          "--norc",
          "-c",
        ];
        if (o.signal === undefined) {
          return completedProcess(await cli.run([...base, o.command]));
        }
        const pidFile = `/tmp/.eve-sbx-spawn-${randomUUID()}.pid`;
        const onAbort = () => void killTree(pidFile);
        o.signal.addEventListener("abort", onAbort, { once: true });
        try {
          return completedProcess(
            await cli.run([...base, wrapPid(pidFile, `(eval ${shellQuote(o.command)})`)], {
              signal: o.signal,
            }),
          );
        } finally {
          o.signal.removeEventListener("abort", onAbort);
        }
      }
      const pidFile = `/tmp/.eve-sbx-spawn-${randomUUID()}.pid`;
      const child = cli.stream(
        [
          ...execPrefix(o.workingDirectory, o.env ?? {}, o.stdin),
          "bash",
          "-c",
          wrapPid(pidFile, `bash -lc ${shellQuote(o.command)}`),
        ],
        { signal: o.signal, stdin: o.stdin },
      );
      o.signal?.addEventListener("abort", () => void killTree(pidFile), { once: true });
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        wait: () => child.wait(),
        async kill() {
          await killTree(pidFile);
          await child.kill();
        },
      };
    },
    async readFile({ path, signal }) {
      const q = shellQuote(path);
      const r = await cli.run(
        ["exec", id, "sh", "-c", `if [ -e ${q} ]; then exec cat ${q}; else exit 43; fi`],
        { signal },
      );
      if (r.exitCode === 43) return null;
      expectOk(r, `read "${path}" from sandbox container`);
      return r.stdoutBytes;
    },
    async removePath({ force, path, recursive, signal }) {
      const flags = `${recursive === true ? "r" : ""}${force === true ? "f" : ""}`;
      expectOk(
        await cli.run(["exec", id, "rm", ...(flags ? [`-${flags}`] : []), "--", path], { signal }),
        `remove "${path}" from sandbox container`,
      );
    },
    async stat(path) {
      const q = shellQuote(path);
      const r = await cli.run([
        "exec",
        id,
        "sh",
        "-c",
        `if [ -d ${q} ]; then printf dir; elif [ -e ${q} ]; then printf file; else exit 43; fi`,
      ]);
      if (r.exitCode === 43) return null;
      expectOk(r, `stat "${path}" in sandbox container`);
      return { kind: r.stdout.trim() === "dir" ? "directory" : "file" };
    },
    stop: async () => {
      await cli.run(["stop", "-t", "0", id]).catch(() => {});
    },
    async writeFiles({ files, signal }) {
      for (const f of files) {
        expectOk(
          await cli.run(
            [
              "exec",
              "-i",
              id,
              "sh",
              "-c",
              `mkdir -p ${shellQuote(posixDirname(f.path))} && cat > ${shellQuote(f.path)}`,
            ],
            { signal, stdin: f.content },
          ),
          `write "${f.path}" into sandbox container`,
        );
      }
    },
  });
}

function assertDockerNetworkPolicy(
  policy: SandboxNetworkPolicy,
): asserts policy is "allow-all" | "deny-all" {
  if (policy !== "allow-all" && policy !== "deny-all") {
    throw new Error(
      'The local Docker sandbox provider supports only the "allow-all" and "deny-all" network ' +
        "policies. Domain-level allow-lists and credential brokering require the Vercel provider (VercelSandbox).",
    );
  }
}

async function setDockerNetworkPolicy(
  cli: DockerCli,
  name: string,
  policy: SandboxNetworkPolicy,
): Promise<void> {
  assertDockerNetworkPolicy(policy);
  const inspect = await cli.run([
    "container",
    "inspect",
    "--format",
    "{{json .NetworkSettings.Networks}}",
    name,
  ]);
  expectOk(inspect, `inspect networks of sandbox container "${name}"`);
  const parsed: unknown = JSON.parse(inspect.stdout.trim() || "{}");
  if (!isObject(parsed)) throw new Error(`Docker returned invalid network settings for "${name}".`);
  const networks = Object.keys(parsed);
  if (policy === "deny-all") {
    for (const net of networks) {
      expectOk(
        await cli.run(["network", "disconnect", "--force", net, name]),
        `disconnect sandbox container "${name}" from network "${net}"`,
      );
    }
    return;
  }
  if (!networks.includes("bridge")) {
    if (networks.includes("none")) {
      expectOk(
        await cli.run(["network", "disconnect", "--force", "none", name]),
        `detach sandbox container "${name}" from the none network`,
      );
    }
    expectOk(
      await cli.run(["network", "connect", "bridge", name]),
      `connect sandbox container "${name}" to the bridge network`,
    );
  }
}

async function materializeDockerfile(files: SandboxPrepareContext["files"], storagePath: string) {
  let content: Uint8Array;
  try {
    content = await files.read("Dockerfile");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  }
  const paths = await files.list();
  const hash = createHash("sha256");
  const contents = await Promise.all(
    paths.map(async (p) => ({ content: await files.read(p), path: p })),
  );
  for (const f of contents) hash.update(f.path).update("\0").update(f.content).update("\0");
  const contentHash = hash.digest("hex");
  const contextPath = join(storagePath, "dockerfiles", contentHash);
  const path = join(contextPath, "Dockerfile");
  if (await pathExists(path)) return { contentHash, contextPath, path };
  await publishDirectoryAtomically(contextPath, async (tempDir) => {
    await Promise.all(
      contents.map(async (f) => {
        const target = join(tempDir, f.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, f.content);
      }),
    );
    if (!paths.includes("Dockerfile")) {
      await mkdir(tempDir, { recursive: true });
      await writeFile(join(tempDir, "Dockerfile"), content);
    }
  });
  return { contentHash, contextPath, path };
}

function expectOk(result: DockerCommandResult, action: string): void {
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to ${action}: ${result.stderr.trim() || result.stdout.trim() || `docker exited with code ${result.exitCode}`}`,
    );
  }
}
