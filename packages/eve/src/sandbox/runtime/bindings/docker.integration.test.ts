import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  DockerDaemonUnavailableError,
  type DockerCli,
} from "#sandbox/runtime/bindings/docker-cli.js";
import { pruneDockerSandboxTemplates } from "#sandbox/runtime/bindings/docker.js";
import { loginShellExecArgs } from "#sandbox/runtime/internal-shell.js";
import { shellQuote } from "#shared/shell-quote.js";
import { EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV } from "#sandbox/runtime/development-run.js";
import {
  createDockerSandboxOptionsHash,
  DEFAULT_DOCKER_SANDBOX_IMAGE,
  resolveDockerSandboxOptions,
} from "#sandbox/runtime/bindings/docker-options.js";
import { dockerTemplateImageReference } from "#sandbox/runtime/bindings/docker-templates.js";
import type {
  DockerSandboxEnvironmentOptions,
  DockerSandboxRuntimeOptions,
} from "#sandbox/contracts/docker-sandbox.js";
import { SandboxSessionGoneError } from "#shared/sandbox-session-gone-error.js";
import { SandboxTemplateNotProvisionedError } from "#shared/sandbox-template-error.js";
import { createDockerSandboxHarness } from "#testing/sandbox/docker-sandbox-runtime.js";
import {
  createFakeDockerCli,
  fakeDockerContainerIdentity,
  findCall,
  isContainerInspect,
  type FakeResponse,
} from "#testing/sandbox/fake-docker-cli.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { createSandboxProviderIdentity } from "#sandbox/runtime/provider-identity.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";

const createScratchDirectory = useTemporaryDirectories();

function createEngine(input: {
  readonly cli: DockerCli;
  readonly options?: DockerSandboxEnvironmentOptions;
  readonly runtimeOptions?: DockerSandboxRuntimeOptions;
}) {
  return createDockerSandboxHarness({
    ...input,
    preparedArtifact: () => ({ imageReference: TEMPLATE_IMAGE }),
    runtimeOptions: input.runtimeOptions ?? {},
  });
}

function isImageInspect(args: readonly string[], reference: string): boolean {
  return args[0] === "image" && args[1] === "inspect" && args.at(-1) === reference;
}

const TEMPLATE_KEY = "eve-sbx-tpl-local-abc123";
const DEFAULT_DOCKER_OPTIONS_HASH = createDockerSandboxOptionsHash(resolveDockerSandboxOptions());
const TEMPLATE_IMAGE = dockerTemplateImageReference({
  optionsHash: DEFAULT_DOCKER_OPTIONS_HASH,
  templateKey: TEMPLATE_KEY,
});
const SESSION_KEY = "eve-sbx-ses-local-session-1";
function providerContainerName(appRoot: string): string {
  return `eve-sbx-${createSandboxProviderIdentity({
    namespace: appRoot,
    sessionId: SESSION_KEY,
    version: 2,
  }).slice(0, 32)}`;
}

describe("Docker provider prewarm", () => {
  it("uses a colocated Dockerfile as the template base image", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const { calls, cli } = createFakeDockerCli((args) => {
      if (
        args[0] === "image" &&
        args[1] === "inspect" &&
        String(args.at(-1)).startsWith("eve-sandbox-template:")
      ) {
        return { exitCode: 1, stderr: "No such image" };
      }
      return undefined;
    });
    await mkdir(join(appRoot, "sandbox"), { recursive: true });
    await writeFile(join(appRoot, "sandbox", "Dockerfile"), "FROM node:26\n");

    await createEngine({ cli }).prepare({
      appRoot,
    });

    expect(findCall(calls, (args) => args[0] === "build")?.args).toEqual([
      "build",
      "--file",
      expect.stringMatching(/[\\/]dockerfiles[\\/][a-f0-9]{64}[\\/]Dockerfile$/u),
      "--tag",
      expect.stringMatching(/^eve-sandbox-dockerfile:/),
      expect.stringMatching(/[\\/]dockerfiles[\\/][a-f0-9]{64}$/u),
    ]);
    expect(findCall(calls, (args) => args[0] === "pull")).toBeUndefined();
    expect(findCall(calls, (args) => args[0] === "run")?.args).toContainEqual(
      expect.stringMatching(/^eve-sandbox-dockerfile:/),
    );
  });

  it.each([
    { env: undefined, expected: "AI_AGENT=eve" },
    { env: { AI_AGENT: "alice-bot" }, expected: "AI_AGENT=alice-bot" },
  ])("sets $expected on the container from environment env $env", async ({ env, expected }) => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const { calls, cli } = createFakeDockerCli((args) =>
      args[0] === "image" &&
      args[1] === "inspect" &&
      String(args.at(-1)).startsWith("eve-sandbox-template:")
        ? { exitCode: 1, stderr: "No such image" }
        : undefined,
    );

    await createEngine({ cli, options: { env } }).prepare({ appRoot });

    const runArgs = findCall(calls, (args) => args[0] === "run")?.args ?? [];
    expect(runArgs.filter((arg) => arg.startsWith("AI_AGENT="))).toEqual([expected]);
    expect(runArgs[runArgs.indexOf(expected) - 1]).toBe("-e");
  });

  it("builds, seeds, commits, and cleans up when the template image is missing", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const { calls, cli } = createFakeDockerCli((args) => {
      if (
        args[0] === "image" &&
        args[1] === "inspect" &&
        String(args.at(-1)).startsWith("eve-sandbox-template:")
      ) {
        return { exitCode: 1, stderr: "No such image" };
      }
      if (isImageInspect(args, DEFAULT_DOCKER_SANDBOX_IMAGE)) {
        return { exitCode: 1, stderr: "No such image" };
      }
      return undefined;
    });

    const result = await createEngine({ cli }).prepare({
      appRoot,
      workspace: [{ content: "# Weather skill\n", relativePath: "skills/weather.md" }],
    });

    expect(result.imageReference).toMatch(/^eve-sandbox-template:/u);

    const pull = findCall(calls, (args) => args[0] === "pull");
    expect(pull?.args).toEqual(["pull", DEFAULT_DOCKER_SANDBOX_IMAGE]);

    const run = findCall(calls, (args) => args[0] === "run");
    expect(run).toBeDefined();
    expect(run?.args).toContain("--entrypoint");
    expect(run?.args).toContain("/bin/sh");
    expect(run?.args).toContain(`eve.sandbox.role=template-build`);
    const buildContainerName = run?.args[run.args.indexOf("--name") + 1];
    expect(buildContainerName).toMatch(/^[a-f0-9]{24}-build-[a-f0-9]{8}$/u);

    const baseSetup = findCall(
      calls,
      (args) =>
        args[0] === "exec" &&
        args[1] === "--user" &&
        args[2] === "root" &&
        args[4] === "/bin/sh" &&
        args[5] === "-c",
    );
    expect(baseSetup?.args[6]).toContain("mkdir -p /workspace");
    expect(baseSetup?.args[6]).toContain("command -v bash");
    expect(baseSetup?.args[6]).not.toContain("apt-get");
    expect(baseSetup?.args[6]).not.toContain("deb.nodesource.com");
    expect(baseSetup?.args[6]).not.toContain("python3");
    expect(baseSetup?.args[6]).not.toContain("ripgrep");

    const seedWrite = findCall(calls, (args) => args[0] === "exec" && args[1] === "-i");
    expect(seedWrite?.args.slice(3)).toEqual(["tar", "-xf", "-", "-C", "/"]);
    expect(
      readTarFileBytes(seedWrite?.stdin, "/workspace/skills/weather.md")?.toString("utf8"),
    ).toBe("# Weather skill\n");

    const stop = findCall(calls, (args) => args[0] === "stop");
    expect(stop?.args).toEqual([
      "stop",
      "-t",
      "0",
      fakeDockerContainerIdentity(buildContainerName!),
    ]);

    const commit = findCall(calls, (args) => args[0] === "commit");
    expect(commit?.args.at(-2)).toBe(fakeDockerContainerIdentity(buildContainerName!));
    expect(commit?.args.at(-1)).toMatch(/^eve-sandbox-template:/u);

    const cleanup = findCall(calls, (args) => args[0] === "rm" && args[1] === "-f");
    expect(cleanup?.args.at(-1)).toBe(buildContainerName);
  });

  it("copies compiled resources into the build container while hydrating a writable template", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const resourcesPath = join(appRoot, "compiled-resources");
    await mkdir(join(resourcesPath, "workspace"), { recursive: true });
    await writeFile(join(resourcesPath, "workspace", "README.md"), "immutable seed");
    const { calls, cli } = createFakeDockerCli((args) => {
      if (
        args[0] === "image" &&
        args[1] === "inspect" &&
        String(args.at(-1)).startsWith("eve-sandbox-template:")
      ) {
        return { exitCode: 1, stderr: "No such image" };
      }
      return undefined;
    });

    await createEngine({ cli }).prepare({
      resourcesKey: "resources-hash",
      resourcesPath,
      appRoot,
    });

    const run = findCall(calls, (args) => args[0] === "run");
    expect(run?.args).not.toContain("--mount");
    expect(findCall(calls, (args) => args[0] === "cp")?.args).toEqual([
      "cp",
      `${join(appRoot, "docker", "resources", "resources-hash")}/.`,
      `${fakeDockerContainerIdentity(run?.args[3] ?? "")}:/eve/resources`,
    ]);
    expect(
      findCall(
        calls,
        (args) =>
          args[0] === "exec" &&
          (args.at(-1) ?? "").includes(
            "cp -a '\\''/eve/resources'\\''/workspace/. '\\''/workspace'\\''/",
          ),
      ),
    ).toBeDefined();
  });

  it("copies resources into the build container when the daemon cannot see the client's paths", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const resourcesPath = join(appRoot, "compiled-resources");
    await mkdir(join(resourcesPath, "workspace"), { recursive: true });
    await writeFile(join(resourcesPath, "workspace", "README.md"), "immutable seed");
    const materialized = join(appRoot, "docker", "resources", "resources-hash");
    const { calls, cli } = createFakeDockerCli((args) => {
      if (args[0] === "run" && args.some((arg) => arg.startsWith("type=bind,"))) {
        return {
          exitCode: 125,
          stderr: `docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: ${materialized}`,
        };
      }
      if (
        args[0] === "image" &&
        args[1] === "inspect" &&
        String(args.at(-1)).startsWith("eve-sandbox-template:")
      ) {
        return { exitCode: 1, stderr: "No such image" };
      }
      return undefined;
    });

    await createEngine({ cli }).prepare({
      resourcesKey: "resources-hash",
      resourcesPath,
      appRoot,
    });

    const run = findCall(calls, (args) => args[0] === "run");
    const buildContainer = run?.args[3] ?? "";
    const identity = fakeDockerContainerIdentity(buildContainer);
    expect(findCall(calls, (args) => args[0] === "cp")?.args).toEqual([
      "cp",
      `${materialized}/.`,
      `${identity}:/eve/resources`,
    ]);
    const order = calls.map(({ args }) => args);
    const copyIndex = order.findIndex((args) => args[0] === "cp");
    const seedIndex = order.findIndex(
      (args) =>
        args[0] === "exec" && (args.at(-1) ?? "").includes("cp -a '\\''/eve/resources'\\''"),
    );
    const cleanupIndex = order.findIndex(
      (args) => args[0] === "exec" && args.includes("rm") && args.at(-1) === "/eve/resources",
    );
    const commitIndex = order.findIndex((args) => args[0] === "commit");
    expect(copyIndex).toBeGreaterThan(-1);
    expect(seedIndex).toBeGreaterThan(copyIndex);
    expect(cleanupIndex).toBeGreaterThan(seedIndex);
    expect(commitIndex).toBeGreaterThan(cleanupIndex);
  });

  it("assigns copied resources to the container's default non-root user before hydrating", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const resourcesPath = join(appRoot, "compiled-resources");
    await mkdir(join(resourcesPath, "workspace"), { recursive: true });
    await writeFile(join(resourcesPath, "workspace", "README.md"), "immutable seed");
    const { calls, cli } = createFakeDockerCli((args) => {
      if (
        args[0] === "image" &&
        args[1] === "inspect" &&
        String(args.at(-1)).startsWith("eve-sandbox-template:")
      ) {
        return { exitCode: 1, stderr: "No such image" };
      }
      if (args[0] === "exec" && args[2] === "/bin/sh" && String(args[4]).includes("id -u")) {
        return { exitCode: 0, stdout: "1000:1000" };
      }
      return undefined;
    });

    await createEngine({ cli }).prepare({
      resourcesKey: "resources-hash",
      resourcesPath,
      appRoot,
    });

    const run = findCall(calls, (args) => args[0] === "run");
    const identity = fakeDockerContainerIdentity(run?.args[3] ?? "");
    const order = calls.map(({ args }) => args);
    const copyIndex = order.findIndex((args) => args[0] === "cp");
    const chownIndex = order.findIndex(
      (args) =>
        args[0] === "exec" &&
        args[1] === "--user" &&
        args[2] === "root" &&
        args[3] === identity &&
        args[4] === "chown" &&
        args[5] === "-Rh" &&
        args[6] === "1000:1000" &&
        args[7] === "/eve/resources",
    );
    const seedIndex = order.findIndex(
      (args) =>
        args[0] === "exec" && (args.at(-1) ?? "").includes("cp -a '\\''/eve/resources'\\''"),
    );
    expect(chownIndex).toBeGreaterThan(copyIndex);
    expect(seedIndex).toBeGreaterThan(chownIndex);
  });

  it("fails with an actionable error when the daemon is unreachable", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const { cli } = createFakeDockerCli((args) => {
      if (args[0] === "version") {
        return { exitCode: 1, stderr: "Cannot connect to the Docker daemon" };
      }
      return undefined;
    });

    await expect(
      createEngine({ cli }).prepare({
        appRoot,
      }),
    ).rejects.toThrow(DockerDaemonUnavailableError);
  });
});

describe("Docker provider create", () => {
  it("throws SandboxTemplateNotProvisionedError when the template image is missing", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const { cli } = createFakeDockerCli((args) => {
      if (isContainerInspect(args)) {
        return { exitCode: 1, stderr: "No such container" };
      }
      if (
        args[0] === "image" &&
        args[1] === "inspect" &&
        String(args.at(-1)).startsWith("eve-sandbox-template:")
      ) {
        return { exitCode: 1, stderr: "No such image" };
      }
      return undefined;
    });

    await expect(
      createEngine({ cli }).openSession({
        appRoot,
        sandboxName: SESSION_KEY,
      }),
    ).rejects.toThrow(SandboxTemplateNotProvisionedError);
  });

  it("preserves the container launch error when a template-backed container fails to start", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const { cli } = createFakeDockerCli((args) => {
      if (isContainerInspect(args)) {
        return { exitCode: 1, stderr: "No such container" };
      }
      if (
        args[0] === "image" &&
        args[1] === "inspect" &&
        String(args.at(-1)).startsWith("eve-sandbox-template:")
      ) {
        return { exitCode: 0, stdout: "sha256:abc\n" };
      }
      if (args[0] === "run") {
        return { exitCode: 1, stderr: "template-backed container failed to start" };
      }
      return undefined;
    });

    await expect(
      createEngine({ cli }).openSession({
        appRoot,
        sandboxName: SESSION_KEY,
      }),
    ).rejects.toThrow("template-backed container failed to start");
  });

  it("creates a session container from the template image with labels and tags", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const previousRunId = process.env[EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV];
    process.env[EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV] = "dev-run-test";
    const { calls, cli } = createFakeDockerCli((args) => {
      if (isContainerInspect(args)) {
        return { exitCode: 1, stderr: "No such container" };
      }
      return undefined;
    });

    try {
      const handle = await createEngine({ cli }).openSession({
        appRoot,
        sandboxName: SESSION_KEY,
      });

      const run = findCall(calls, (args) => args[0] === "run");
      expect(run?.args).toContain(providerContainerName(appRoot));
      expect(run?.args).toContain("eve.sandbox.role=session");
      expect(run?.args.at(-3)).toBe(TEMPLATE_IMAGE);

      expect(
        findCall(calls, (args) => args[0] === "exec" && args.includes("/bin/sh")),
      ).toBeUndefined();

      await handle.connection.stop();
      expect(findCall(calls, (args) => args[0] === "stop")?.args).toEqual([
        "stop",
        "-t",
        "0",
        fakeDockerContainerIdentity(providerContainerName(appRoot)),
      ]);
    } finally {
      if (previousRunId === undefined) {
        delete process.env[EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV];
      } else {
        process.env[EVE_DEVELOPMENT_SANDBOX_RUN_ID_ENV] = previousRunId;
      }
    }
  });

  it("restarts a stopped session container instead of creating a new one", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const { calls, cli } = createFakeDockerCli((args) => {
      if (isContainerInspect(args)) {
        return { exitCode: 0, stdout: "false\n" };
      }
      return undefined;
    });

    await createEngine({ cli }).openSession({
      appRoot,
      sandboxName: SESSION_KEY,
    });

    expect(findCall(calls, (args) => args[0] === "start")?.args).toEqual([
      "start",
      providerContainerName(appRoot),
    ]);
    expect(findCall(calls, (args) => args[0] === "run")).toBeUndefined();
  });

  it("reattaches to a running container without docker run or start", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const { calls, cli } = createFakeDockerCli((args) => {
      if (isContainerInspect(args)) {
        return { exitCode: 0, stdout: "true\n" };
      }
      return undefined;
    });

    const engine = createEngine({ cli });
    const { state } = await engine.start({ appRoot, sandboxName: SESSION_KEY });
    await engine.openSession({
      existing: state,
      appRoot,
      sandboxName: SESSION_KEY,
    });

    expect(findCall(calls, (args) => args[0] === "start")).toBeUndefined();
    expect(findCall(calls, (args) => args[0] === "run")).toBeUndefined();
  });

  it("reports a session as gone only when Docker has no such container", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    let inspect: FakeResponse = { exitCode: 0, stdout: "true\n" };
    const { cli } = createFakeDockerCli((args) => (isContainerInspect(args) ? inspect : undefined));
    const engine = createEngine({ cli });
    const { state } = await engine.start({ appRoot, sandboxName: SESSION_KEY });
    const resume = () => engine.openSession({ existing: state, appRoot, sandboxName: SESSION_KEY });

    inspect = { exitCode: 1, stderr: "Cannot connect to the Docker daemon. Is it running?" };
    const unavailable = resume();
    await expect(unavailable).rejects.toThrow("Cannot connect to the Docker daemon");
    await expect(unavailable).rejects.not.toBeInstanceOf(SandboxSessionGoneError);

    inspect = { exitCode: 1, stderr: "Error: No such container: eve-session" };
    await expect(resume()).rejects.toBeInstanceOf(SandboxSessionGoneError);
  });

  it("attaches to the peer container when another process wins the create race", async () => {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    let peerCreated = false;
    const { calls, cli } = createFakeDockerCli((args) => {
      if (isContainerInspect(args)) {
        return peerCreated
          ? { exitCode: 0, stdout: "true\n" }
          : { exitCode: 1, stderr: "Error: No such container" };
      }
      if (args[0] === "run") {
        peerCreated = true;
        return {
          exitCode: 125,
          stderr: `docker: Error response from daemon: Conflict. The container name "/${providerContainerName(appRoot)}" is already in use by container "d6b4ad87".`,
        };
      }
      return undefined;
    });

    await createEngine({ cli }).openSession({ appRoot, sandboxName: SESSION_KEY });

    expect(calls.filter(({ args }) => args[0] === "run")).toHaveLength(1);
    expect(findCall(calls, (args) => args[0] === "start")).toBeUndefined();
  });

  async function createRunningSessionHandle(input: {
    readonly respond?: (args: readonly string[]) => FakeResponse | undefined;
    readonly options?: DockerSandboxEnvironmentOptions;
  }) {
    const appRoot = await createScratchDirectory("eve-docker-sandbox-");
    const { calls, cli, killedStreams } = createFakeDockerCli((args) => {
      if (isContainerInspect(args) && args[3] === "{{.State.Running}}") {
        return { exitCode: 0, stdout: "true\n" };
      }
      return input.respond?.(args);
    });
    const handle = await createEngine({ cli, options: input.options }).openSession({
      appRoot,
      sandboxName: SESSION_KEY,
    });
    return { appRoot, calls, handle, killedStreams };
  }

  it("spawns commands through a pid-recording bash -lc wrapper with cwd and env", async () => {
    const { appRoot, calls, handle } = await createRunningSessionHandle({
      respond: (args) => {
        if (args[0] === "exec" && args.includes("bash")) {
          return { exitCode: 0, streamStdout: "staging\n" };
        }
        return undefined;
      },
    });

    const result = await handle.sandbox.run({
      command: 'echo "$DEPLOY_ENV"',
      env: { DEPLOY_ENV: "staging" },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("staging");

    const exec = findCall(calls, (args) => args[0] === "exec" && args.includes("bash"));
    expect(exec?.args.slice(0, 8)).toEqual([
      "exec",
      "-w",
      "/workspace",
      "-e",
      "DEPLOY_ENV=staging",
      fakeDockerContainerIdentity(providerContainerName(appRoot)),
      "bash",
      "-c",
    ]);
    const wrapper = String(exec?.args.at(-1));
    expect(wrapper).toMatch(/^echo "\$\$" > '\/tmp\/\.eve-sbx-spawn-[0-9a-f-]+\.pid'; /);
    expect(wrapper).toContain(
      `bash ${loginShellExecArgs('echo "$DEPLOY_ENV"').map(shellQuote).join(" ")}`,
    );
    expect(wrapper).toMatch(/status=\$\?; rm -f '[^']+'; exit \$status$/);
  });

  it("runs internal commands through a single non-login bash and only tracks pidfiles when abortable", async () => {
    const { runInternalCommand } = await import("#sandbox/runtime/internal-shell.js");
    const { calls, handle } = await createRunningSessionHandle({
      respond: (args) => {
        if (args[0] === "exec" && args.includes("--noprofile")) {
          return { exitCode: 0, stdout: "ok\n" };
        }
        return undefined;
      },
    });

    await expect(
      runInternalCommand(handle.sandbox, { command: "test -e /workspace/a" }),
    ).resolves.toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "ok\n",
    });
    const directExec = findCall(
      calls,
      (args) => args[0] === "exec" && args.includes("--noprofile"),
    );
    expect(directExec?.args.slice(-5)).toEqual([
      "bash",
      "--noprofile",
      "--norc",
      "-c",
      "test -e /workspace/a",
    ]);

    calls.length = 0;
    const controller = new AbortController();
    await runInternalCommand(handle.sandbox, {
      command: "rg needle /workspace",
      signal: controller.signal,
    });
    const abortableExec = findCall(
      calls,
      (args) => args[0] === "exec" && args.includes("--noprofile"),
    );
    expect(abortableExec?.args.slice(-5, -1)).toEqual(["bash", "--noprofile", "--norc", "-c"]);
    expect(String(abortableExec?.args.at(-1))).toMatch(
      /^echo "\$\$" > '\/tmp\/\.eve-sbx-spawn-[0-9a-f-]+\.pid'; \(eval 'rg needle \/workspace'\); /,
    );
  });

  it("kill() tree-kills inside the container before killing the docker exec client", async () => {
    const { appRoot, calls, handle, killedStreams } = await createRunningSessionHandle({});

    const spawned = await handle.sandbox.spawn({ command: "sleep 300" });
    const spawnExec = findCall(calls, (args) => args[0] === "exec" && args.includes("bash"));
    const wrapper = String(spawnExec?.args.at(-1));
    const pidFilePath = /'(\/tmp\/\.eve-sbx-spawn-[0-9a-f-]+\.pid)'/.exec(wrapper)?.[1];
    expect(pidFilePath).toBeDefined();

    await spawned.kill();

    const treeKill = findCall(calls, (args) => args.includes("eve-kill-tree"));
    expect(treeKill?.args.slice(0, 2)).toEqual([
      "exec",
      fakeDockerContainerIdentity(providerContainerName(appRoot)),
    ]);
    expect(treeKill?.args.at(-1)).toBe(pidFilePath);
    expect(String(treeKill?.args.at(-3))).toContain("kill_tree");
    expect(killedStreams).toHaveLength(1);
  });

  it("abort tree-kills the spawned process inside the container", async () => {
    const { calls, handle } = await createRunningSessionHandle({});
    const controller = new AbortController();

    await handle.sandbox.spawn({ signal: controller.signal, command: "sleep 300" });
    expect(findCall(calls, (args) => args.includes("eve-kill-tree"))).toBeUndefined();

    controller.abort();
    await vi.waitFor(
      () => expect(findCall(calls, (args) => args.includes("eve-kill-tree"))).toBeDefined(),
      { timeout: 10_000 },
    );
  });

  it("returns null from readFile for a missing path via the sentinel exit code", async () => {
    const { handle } = await createRunningSessionHandle({
      respond: (args) => {
        if (args[0] === "exec" && String(args.at(-1)).includes("exit 43")) {
          return { exitCode: 43 };
        }
        return undefined;
      },
    });

    await expect(handle.sandbox.readTextFile({ path: "missing.txt" })).resolves.toBeNull();
  });

  it("round-trips binary bytes through writeFile and readFile", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);
    let written: Buffer | undefined;
    const { calls, handle } = await createRunningSessionHandle({
      respond: (args) => {
        if (args[0] === "exec" && String(args.at(-1)).includes("; cat '")) {
          return { exitCode: 0, streamStdout: written ?? Buffer.alloc(0) };
        }
        return undefined;
      },
    });

    await handle.sandbox.writeBinaryFile({ content: bytes, path: "assets/fixture.bin" });
    const write = findCall(calls, (args) => args[0] === "exec" && args[1] === "-i");
    expect(write?.args.slice(3)).toEqual(["tar", "-xf", "-", "-C", "/"]);
    written = readTarFileBytes(write?.stdin, "/workspace/assets/fixture.bin");
    expect(written?.equals(bytes)).toBe(true);

    const readBack = await handle.sandbox.readBinaryFile({ path: "assets/fixture.bin" });
    expect(readBack === null ? null : Buffer.from(readBack).equals(bytes)).toBe(true);
  });

  it("streams readFile and stops the container read when the reader cancels", async () => {
    const chunk = new Uint8Array(64 * 1024);
    let delivered = 0;
    const { calls, handle, killedStreams } = await createRunningSessionHandle({
      respond: (args) => {
        if (args[0] === "exec" && String(args.at(-1)).includes("; cat '")) {
          return {
            exitCode: 0,
            streamStdout: new ReadableStream<Uint8Array>({
              pull(controller) {
                delivered += chunk.byteLength;
                controller.enqueue(chunk);
              },
            }),
          };
        }
        return undefined;
      },
    });

    const stream = await handle.sandbox.readFile({ path: "/dev/zero" });
    const reader = stream!.getReader();
    await reader.read();
    await reader.cancel();

    expect(delivered).toBeLessThan(1024 * 1024);
    const read = findCall(calls, (args) => String(args.at(-1)).includes("; cat '"));
    const pidFilePath = /'(\/tmp\/\.eve-sbx-spawn-[0-9a-f-]+\.pid)'/.exec(
      String(read?.args.at(-1)),
    )?.[1];
    expect(pidFilePath).toBeDefined();
    expect(findCall(calls, (args) => args.includes("eve-kill-tree"))?.args.at(-1)).toBe(
      pidFilePath,
    );
    expect(killedStreams.some((args) => String(args.at(-1)).includes("; cat '"))).toBe(true);
  });

  it("reports a failed container read with its stderr", async () => {
    const { handle } = await createRunningSessionHandle({
      respond: (args) => {
        if (args[0] === "exec" && String(args.at(-1)).includes("; cat '")) {
          return { exitCode: 1 };
        }
        return undefined;
      },
    });

    await expect(handle.sandbox.readBinaryFile({ path: "locked.txt" })).rejects.toThrow(
      'Failed to read "/workspace/locked.txt" from sandbox container: exit code 1',
    );
  });

  it("maps removePath options onto rm flags", async () => {
    const { appRoot, calls, handle } = await createRunningSessionHandle({});

    await handle.sandbox.removePath({ force: true, path: "skills/tenant", recursive: true });

    const remove = findCall(calls, (args) => args[0] === "exec" && args.includes("rm"));
    expect(remove?.args).toEqual([
      "exec",
      fakeDockerContainerIdentity(providerContainerName(appRoot)),
      "rm",
      "-rf",
      "--",
      "/workspace/skills/tenant",
    ]);
  });

  it("applies deny-all by disconnecting every container network", async () => {
    const { appRoot, calls, handle } = await createRunningSessionHandle({
      respond: (args) => {
        if (isContainerInspect(args) && args[3] === "{{json .NetworkSettings.Networks}}") {
          return { exitCode: 0, stdout: '{"bridge":{}}' };
        }
        return undefined;
      },
    });

    await handle.sandbox.setNetworkPolicy("deny-all");

    expect(
      findCall(calls, (args) => args[0] === "network" && args[1] === "disconnect")?.args,
    ).toEqual([
      "network",
      "disconnect",
      "--force",
      "bridge",
      fakeDockerContainerIdentity(providerContainerName(appRoot)),
    ]);
  });

  it("applies allow-all to a deny-all-created container by detaching none before bridge", async () => {
    const { appRoot, calls, handle } = await createRunningSessionHandle({
      respond: (args) => {
        if (isContainerInspect(args) && args[3] === "{{json .NetworkSettings.Networks}}") {
          return { exitCode: 0, stdout: '{"none":{}}' };
        }
        return undefined;
      },
    });

    await handle.sandbox.setNetworkPolicy("allow-all");

    const networkCalls = calls
      .filter((call) => call.args[0] === "network")
      .map((call) => call.args);
    expect(networkCalls).toEqual([
      [
        "network",
        "disconnect",
        "--force",
        "none",
        fakeDockerContainerIdentity(providerContainerName(appRoot)),
      ],
      ["network", "connect", "bridge", fakeDockerContainerIdentity(providerContainerName(appRoot))],
    ]);
  });

  it("rejects domain-level network policies with guidance toward the Vercel provider", async () => {
    const { handle } = await createRunningSessionHandle({});

    await expect(handle.sandbox.setNetworkPolicy({ allow: { "*": [] } } as never)).rejects.toThrow(
      /Vercel provider/,
    );
  });
});

describe("Docker template prune", () => {
  function createImageStoreDockerCli() {
    const images = new Set<string>();
    const fake = createFakeDockerCli((args) => {
      const reference = String(args.at(-1));
      if (args[0] === "image" && args[1] === "inspect") {
        return images.has(reference) ? undefined : { exitCode: 1, stderr: "No such image" };
      }
      if (args[0] === "build") images.add(args[args.indexOf("--tag") + 1]!);
      if (args[0] === "pull" || args[0] === "commit") images.add(reference);
      if (args[0] === "rmi" && !images.delete(reference)) {
        return { exitCode: 1, stderr: `No such image: ${reference}` };
      }
      return undefined;
    });
    return { ...fake, images };
  }

  async function prepareLikeDevelopment(appRoot: string, cli: DockerCli) {
    return await createDockerSandboxHarness({ cli }).prepare({
      appRoot,
      storagePath: resolveSandboxCacheDirectory(appRoot),
    });
  }

  async function pruneEverything(appRoot: string, cli: DockerCli) {
    await pruneDockerSandboxTemplates({
      appRoot,
      dockerCli: cli,
      now: Date.now() + 60_000,
      recentWindowMs: 0,
      retainCount: 0,
    });
  }

  it("removes a stale template image that prepare recorded", async () => {
    const appRoot = await createScratchDirectory("eve-docker-prune-");
    const { cli, images } = createImageStoreDockerCli();

    const { imageReference } = await prepareLikeDevelopment(appRoot, cli);
    expect(images).toContain(imageReference);

    await pruneEverything(appRoot, cli);

    expect(images).not.toContain(imageReference);
  });

  it("removes the Dockerfile image a stale template was built from", async () => {
    const appRoot = await createScratchDirectory("eve-docker-prune-");
    const { calls, cli, images } = createImageStoreDockerCli();
    await mkdir(join(appRoot, "sandbox"), { recursive: true });
    await writeFile(join(appRoot, "sandbox", "Dockerfile"), "FROM node:26\n");

    await prepareLikeDevelopment(appRoot, cli);
    await pruneEverything(appRoot, cli);

    expect(findCall(calls, (args) => args[0] === "build")).toBeDefined();
    expect([...images].filter((image) => image.startsWith("eve-sandbox-dockerfile:"))).toEqual([]);
  });

  it("extracts batched tar writes byte-for-byte with real tar including overwrites, binary data, and long paths", async () => {
    const { readFile } = await import("node:fs/promises");
    const { spawnSync } = await import("node:child_process");
    const { createDockerConnection } =
      await import("#sandbox/runtime/bindings/docker-connection.js");
    const dir = await createScratchDirectory("eve-docker-tar-");
    const cli: DockerCli = {
      async run(args, opts) {
        const idx = args.indexOf("tar");
        const tarArgs = idx === -1 ? [] : [...args.slice(idx + 1)];
        const cIdx = tarArgs.indexOf("-C");
        if (cIdx !== -1) tarArgs[cIdx + 1] = dir;
        const r = spawnSync("tar", tarArgs, { input: opts?.stdin });
        return {
          exitCode: r.status ?? 1,
          stderr: r.stderr?.toString("utf8") ?? "",
          stdout: r.stdout?.toString("utf8") ?? "",
          stdoutBytes: r.stdout ?? Buffer.alloc(0),
        };
      },
      stream() {
        throw new Error("unused");
      },
    };
    const connection = createDockerConnection({ cli, containerIdentity: "sha256:test" });
    const binary = new Uint8Array([0, 1, 2, 255, 10, 0]);
    const longPath = `/workspace/${"deep-dir/".repeat(16)}leaf.txt`;
    await connection.writeFiles({
      files: [
        { content: Buffer.from("first"), path: "/workspace/a/file.txt" },
        { content: new Uint8Array(0), path: "/workspace/a/empty.txt" },
        { content: binary, path: "/workspace/b/raw.bin" },
        { content: Buffer.from("second"), path: "/workspace/a/file.txt" },
        { content: Buffer.from("long-ok"), path: longPath },
      ],
    });

    expect(await readFile(join(dir, "workspace/a/file.txt"), "utf8")).toBe("second");
    expect(await readFile(join(dir, "workspace/a/empty.txt"))).toEqual(Buffer.alloc(0));
    expect(await readFile(join(dir, "workspace/b/raw.bin"))).toEqual(Buffer.from(binary));
    expect(await readFile(join(dir, longPath.slice(1)), "utf8")).toBe("long-ok");
  });
});

function readTarFileBytes(buf: Buffer | undefined, targetPath: string): Buffer | undefined {
  if (!buf) return undefined;
  const want = targetPath.replace(/^\/+/u, "");
  let offset = 0;
  let found: Buffer | undefined;
  while (offset + 512 <= buf.byteLength) {
    const header = buf.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/u, "");
    const sizeOctal = header
      .subarray(124, 136)
      .toString("ascii")
      .replace(/[\0 ]+$/u, "")
      .trim();
    const size = sizeOctal.length === 0 ? 0 : Number.parseInt(sizeOctal, 8);
    const typeflag = String.fromCharCode(header[156]!);
    const data = buf.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    const full = prefix.length > 0 ? `${prefix}/${name}` : name;
    if ((typeflag === "0" || typeflag === "\0") && full === want) {
      found = Buffer.from(data);
    }
  }
  return found;
}
