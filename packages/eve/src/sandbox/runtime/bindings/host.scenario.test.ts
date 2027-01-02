import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { isCompiledChannel, setChannelInstrumentationKind } from "#channel/compiled-channel.js";
import { attachSlackFiles } from "#channels/slack/attach-files.js";
import { slackChannel } from "#channels/slack/slackChannel.js";

import { executeBashOnSandbox } from "#sandbox/runtime/bash.js";
import { runInternalCommand } from "#sandbox/runtime/internal-shell.js";
import { executeReadFileOnSandbox } from "#sandbox/runtime/read-file.js";
import { streamToBuffer } from "#sandbox/runtime/stream-utils.js";
import { executeWriteFileOnSandbox } from "#sandbox/runtime/write-file.js";
import { createSandboxEnvironmentHarness } from "#testing/sandbox/sandbox-provider-harness.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { SandboxSessionGoneError } from "#public/sandbox/provider.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import {
  removeSkillPackageFromSandbox,
  writeSkillPackageToSandbox,
} from "#sandbox/skill-package.js";
import { MODEL_HOST_SKILL_ROOT } from "#sandbox/skill-paths.js";

const createScratchDirectory = useTemporaryDirectories();

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return (await streamToBuffer(stream)).toString("utf8");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidFile(path: string): Promise<number> {
  await vi.waitFor(
    () => expect(existsSync(path) && readFileSync(path, "utf8").trim()).toMatch(/^[1-9]\d*$/u),
    { timeout: 5_000 },
  );
  return Number(readFileSync(path, "utf8").trim());
}

describe.skipIf(process.platform === "win32")("HostSandbox live host execution", () => {
  it("runs directly in the configured host cwd with direct fs I/O, fast paths, and stdin support", async () => {
    const workdir = await createScratchDirectory("eve-host-cwd-");
    const storagePath = await createScratchDirectory("eve-host-storage-");
    const env = HostSandbox.environment({
      env: { HOST_CUSTOM: "from-env" },
    });
    const harness = createSandboxEnvironmentHarness(env);
    const prepared = await harness.prepare({ appRoot: storagePath, storagePath });
    const { connection, sandbox, state } = await harness.start({
      appRoot: storagePath,
      options: { cwd: workdir, env: { OPEN_CUSTOM: "from-open" } },
      prepared,
      sandboxName: "host-session-1",
    });

    try {
      expect(connection.close).toBeUndefined();
      expect(sandbox.resolvePath(".")).toBe(workdir);
      expect(sandbox.resolvePath("src/app.ts")).toBe(join(workdir, "src/app.ts"));

      await expect(sandbox.readBinaryFile({ path: "missing.txt" })).resolves.toBeNull();
      await expect(sandbox.readBinaryFile({ path: workdir })).rejects.toThrow(/EISDIR/u);

      const writeRes = await executeWriteFileOnSandbox(sandbox, {
        content: "line 1\nline 2\n",
        filePath: "nested/hello.txt",
      });
      expect(writeRes).toEqual({ existed: false, path: join(workdir, "nested/hello.txt") });
      expect(await readFile(join(workdir, "nested/hello.txt"), "utf8")).toBe("line 1\nline 2\n");

      const readRes = await executeReadFileOnSandbox(sandbox, { filePath: "nested/hello.txt" });
      expect(readRes.content).toBe("1: line 1\n2: line 2");

      const runRes = await sandbox.run({
        command: 'printf "%s|%s|%s|%s" "$(pwd)" "$AI_AGENT" "$HOST_CUSTOM" "$OPEN_CUSTOM"',
      });
      expect(runRes.exitCode).toBe(0);
      expect(runRes.stdout).toContain(`|eve|from-env|from-open`);

      const bashRes = await executeBashOnSandbox(sandbox, {
        command: "cat nested/hello.txt",
      });
      expect(bashRes).toEqual({
        exitCode: 0,
        status: "completed",
        stderr: "",
        stdout: "line 1\nline 2\n",
        truncated: false,
      });

      const dashRes = await sandbox.run({ command: "--version" });
      expect(dashRes.exitCode).not.toBe(0);
      expect(dashRes.stdout).not.toContain("GNU bash");

      const proc = await sandbox.spawn({ command: "cat", stdin: true });
      const writer = proc.stdin!.getWriter();
      await writer.write(new TextEncoder().encode("via-stdin\n"));
      await writer.close();
      expect((await proc.wait()).exitCode).toBe(0);
      expect((await readStreamText(proc.stdout)).trim()).toBe("via-stdin");

      await sandbox.removePath({ path: "nested", recursive: true });
      expect(existsSync(join(workdir, "nested"))).toBe(false);
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-session-1",
        state,
      });
    }

    expect(existsSync(workdir)).toBe(true);
  });

  it("isolates static and dynamic skills in storagePath under EVE_SKILLS_DIR without touching cwd or HOME", async () => {
    const workdir = await createScratchDirectory("eve-host-skills-cwd-");
    const fakeHome = await createScratchDirectory("eve-host-skills-home-");
    const storagePath = await createScratchDirectory("eve-host-skills-storage-");
    const userSkillDir = join(fakeHome, ".agents/skills/dynamic-skill");
    await mkdir(userSkillDir, { recursive: true });
    await writeFile(join(userSkillDir, "SKILL.md"), "user personal skill\n");

    const env = HostSandbox.environment({
      env: { HOME: fakeHome },
    });
    const harness = createSandboxEnvironmentHarness(env);
    const prepared = await harness.prepare({
      appRoot: storagePath,
      skills: [
        { content: "# Investigate\n", relativePath: "investigate/SKILL.md" },
        { content: "printf 'script-ok'\n", relativePath: "investigate/scripts/check.sh" },
      ],
      storagePath,
    });
    const { sandbox, state } = await harness.start({
      appRoot: storagePath,
      options: { cwd: workdir },
      prepared,
      sandboxName: "host-skills-session",
    });

    let skillsDir = "";
    try {
      const skillsDirProbe = await sandbox.run({ command: 'printf "%s" "$EVE_SKILLS_DIR"' });
      expect(skillsDirProbe.exitCode).toBe(0);
      skillsDir = skillsDirProbe.stdout;
      expect(skillsDir.startsWith(join(storagePath, "host/sessions"))).toBe(true);

      const readSkill = await executeReadFileOnSandbox(sandbox, {
        filePath: `${MODEL_HOST_SKILL_ROOT}/investigate/SKILL.md`,
      });
      expect(readSkill.content).toBe("1: # Investigate");

      const scriptRun = await sandbox.run({
        command: 'sh "$EVE_SKILLS_DIR/investigate/scripts/check.sh"',
      });
      expect(scriptRun.exitCode).toBe(0);
      expect(scriptRun.stdout).toBe("script-ok");

      await writeSkillPackageToSandbox({
        sandbox,
        skill: {
          content: "# Agent Dynamic\n",
          description: "dynamic",
          files: [
            { content: Buffer.from("# Agent Dynamic\n"), relativePath: "SKILL.md" },
            { content: Buffer.from("ref data\n"), relativePath: "refs/info.txt" },
          ],
          name: "dynamic-skill",
        },
      });
      const readDynamic = await executeReadFileOnSandbox(sandbox, {
        filePath: `${MODEL_HOST_SKILL_ROOT}/dynamic-skill/refs/info.txt`,
      });
      expect(readDynamic.content).toBe("1: ref data");

      await removeSkillPackageFromSandbox({ name: "investigate", sandbox });
      const resumed = await harness.openSession({
        appRoot: storagePath,
        existing: state,
        prepared,
        sandboxName: "host-skills-session",
      });
      await expect(
        resumed.sandbox.readBinaryFile({ path: join(skillsDir, "investigate/scripts/check.sh") }),
      ).resolves.toBeNull();

      await removeSkillPackageFromSandbox({ name: "dynamic-skill", sandbox });
      expect(await readFile(join(userSkillDir, "SKILL.md"), "utf8")).toBe("user personal skill\n");
      expect(existsSync(join(fakeHome, ".agents/skills/investigate"))).toBe(false);
      expect(existsSync(join(workdir, "skills"))).toBe(false);
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-skills-session",
        state,
      });
    }

    expect(existsSync(skillsDir)).toBe(false);
    expect(existsSync(workdir)).toBe(true);
    expect(await readFile(join(userSkillDir, "SKILL.md"), "utf8")).toBe("user personal skill\n");
  });

  it("preserves open() cwd and env across resume() and throws SandboxSessionGoneError if cwd disappears", async () => {
    const workdir = await createScratchDirectory("eve-host-resume-cwd-");
    const storagePath = await createScratchDirectory("eve-host-resume-storage-");
    const env = HostSandbox.environment({ inheritEnv: false });
    const harness = createSandboxEnvironmentHarness(env);
    const prepared = await harness.prepare({ appRoot: storagePath, storagePath });
    const { state } = await harness.start({
      appRoot: storagePath,
      options: { cwd: workdir, env: { PATH: process.env.PATH ?? "/usr/bin", TASK_TAG: "v42" } },
      prepared,
      sandboxName: "host-resume-session",
    });

    try {
      const resumed = await harness.openSession({
        appRoot: storagePath,
        existing: state,
        prepared,
        sandboxName: "host-resume-session",
      });
      const result = await resumed.sandbox.run({ command: 'printf "%s" "$TASK_TAG"' });
      expect(result.stdout).toBe("v42");

      await rm(workdir, { force: true, recursive: true });
      await expect(
        harness.openSession({
          appRoot: storagePath,
          existing: state,
          prepared,
          sandboxName: "host-resume-session",
        }),
      ).rejects.toBeInstanceOf(SandboxSessionGoneError);
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-resume-session",
        state,
      });
    }
  });

  it("kills child process groups (including unread stdout and redirected background jobs) on abort, stop(), and onSessionEnd without deleting host files", async () => {
    const workdir = await createScratchDirectory("eve-host-proc-cwd-");
    const storagePath = await createScratchDirectory("eve-host-proc-storage-");
    const sentinel = join(workdir, "keep.txt");
    await writeFile(sentinel, "precious\n");

    const env = HostSandbox.environment();
    const harness = createSandboxEnvironmentHarness(env);
    const prepared = await harness.prepare({
      appRoot: storagePath,
      skills: [{ content: "# Keep\n", relativePath: "keep/SKILL.md" }],
      storagePath,
    });
    const { connection, sandbox, state } = await harness.start({
      appRoot: storagePath,
      options: { cwd: workdir },
      prepared,
      sandboxName: "host-proc-session",
    });

    try {
      const skillsDir = (await sandbox.run({ command: 'printf "%s" "$EVE_SKILLS_DIR"' })).stdout;

      const noisyPidFile = join(workdir, "noisy.pid");
      const noisy = await sandbox.spawn({
        command: `echo $$ > ${JSON.stringify(noisyPidFile)}; head -c 65536 /dev/zero | tr '\\0' x; sleep 60`,
      });
      const noisyPid = await waitForPidFile(noisyPidFile);
      await noisy.kill();
      await noisy.wait();
      await vi.waitFor(() => expect(isProcessAlive(noisyPid)).toBe(false), { timeout: 5_000 });

      const abortPidFile = join(workdir, "abort-child.pid");
      const controller = new AbortController();
      const aborted = await sandbox.spawn({
        command: `sleep 60 & echo $! > ${JSON.stringify(abortPidFile)}; wait`,
        signal: controller.signal,
      });
      const survivor = await sandbox.spawn({
        command: "sleep 0.2; printf 'alive'",
      });
      const abortGrandchildPid = await waitForPidFile(abortPidFile);
      expect(isProcessAlive(abortGrandchildPid)).toBe(true);

      controller.abort(new Error("stop one"));
      await expect(aborted.wait()).rejects.toThrow("stop one");
      await vi.waitFor(() => expect(isProcessAlive(abortGrandchildPid)).toBe(false), {
        timeout: 5_000,
      });

      expect((await survivor.wait()).exitCode).toBe(0);
      expect(await readStreamText(survivor.stdout)).toBe("alive");

      const detachedPidFile = join(workdir, "detached.pid");
      const bgSpawn = await sandbox.spawn({
        command: `sleep 60 </dev/null >/dev/null 2>&1 & echo $! > ${JSON.stringify(detachedPidFile)}`,
      });
      expect((await bgSpawn.wait()).exitCode).toBe(0);
      const detachedPid = await waitForPidFile(detachedPidFile);
      expect(isProcessAlive(detachedPid)).toBe(true);

      await connection.stop();
      await vi.waitFor(() => expect(isProcessAlive(detachedPid)).toBe(false), { timeout: 5_000 });
      expect(existsSync(skillsDir)).toBe(true);

      const runAbortController = new AbortController();
      const runAbortPidFile = join(workdir, "run-abort.pid");
      const abortedRun = sandbox.run({
        command: `sleep 60 & echo $! > ${JSON.stringify(runAbortPidFile)}; wait`,
        signal: runAbortController.signal,
      });
      const runAbortPid = await waitForPidFile(runAbortPidFile);
      runAbortController.abort(new Error("custom run reason"));
      await expect(abortedRun).rejects.toThrow("custom run reason");
      await vi.waitFor(() => expect(isProcessAlive(runAbortPid)).toBe(false), { timeout: 5_000 });

      await expect(
        runInternalCommand(sandbox, {
          command: "head -c 5242880 /dev/zero | tr '\\0' a",
        }),
      ).rejects.toThrow(/exceeded the 4194304-byte limit/u);

      const bashAbortController = new AbortController();
      const bashAbortPidFile = join(workdir, "bash-abort.pid");
      const abortedBash = executeBashOnSandbox(
        sandbox,
        { command: `sleep 60 & echo $! > ${JSON.stringify(bashAbortPidFile)}; wait` },
        { abortSignal: bashAbortController.signal },
      );
      const bashAbortPid = await waitForPidFile(bashAbortPidFile);
      bashAbortController.abort(new Error("stop bash"));
      await expect(abortedBash).rejects.toThrow("stop bash");
      await vi.waitFor(() => expect(isProcessAlive(bashAbortPid)).toBe(false), { timeout: 5_000 });

      const bashYieldPidFile = join(workdir, "bash-yield.pid");
      const yielded = await executeBashOnSandbox(
        sandbox,
        {
          command: `sleep 60 & echo $! > ${JSON.stringify(bashYieldPidFile)}; wait`,
          timeout: 1,
        },
        { onTimeout: "background" },
      );
      expect(yielded.status).toBe("running");
      if (yielded.status === "running") {
        expect(yielded.outputDirectory.startsWith(join(storagePath, "host/sessions"))).toBe(true);
      }
      const bashYieldPid = await waitForPidFile(bashYieldPidFile);
      expect(isProcessAlive(bashYieldPid)).toBe(true);

      await connection.stop();
      await vi.waitFor(() => expect(isProcessAlive(bashYieldPid)).toBe(false), { timeout: 5_000 });
      expect(existsSync(skillsDir)).toBe(true);

      const endPidFile = join(workdir, "end-child.pid");
      const leftover = await sandbox.spawn({
        command: `sleep 60 & echo $! > ${JSON.stringify(endPidFile)}; wait`,
      });
      const endGrandchildPid = await waitForPidFile(endPidFile);
      expect(isProcessAlive(endGrandchildPid)).toBe(true);

      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-proc-session",
        state,
      });
      expect((await leftover.wait()).exitCode).not.toBe(0);
      await vi.waitFor(() => expect(isProcessAlive(endGrandchildPid)).toBe(false), {
        timeout: 5_000,
      });
      expect(existsSync(skillsDir)).toBe(false);
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-proc-session",
        state,
      });
    }

    expect(await readFile(sentinel, "utf8")).toBe("precious\n");
  });

  it("verifies canonical workspace files for attachSlackFiles without bash or GNU realpath", async () => {
    const parent = await createScratchDirectory("eve-host-attach-");
    const workdir = join(parent, "workdir");
    const storagePath = join(parent, "storage");
    const outsideFile = join(parent, "secret.txt");
    await mkdir(join(workdir, "subdir"), { recursive: true });
    await mkdir(storagePath, { recursive: true });
    await writeFile(outsideFile, "top-secret");
    await writeFile(join(workdir, "report.csv"), "a,b\n1,2\n");
    await symlink(outsideFile, join(workdir, "escape.txt"));

    const harness = createSandboxEnvironmentHarness(
      HostSandbox.environment({
        cwd: workdir,
        env: { PATH: "" },
        inheritEnv: false,
        shell: "/bin/sh",
      }),
    );
    const { sandbox, state } = await harness.start({
      appRoot: storagePath,
      sandboxName: "host-attach-session",
    });

    const uploaded: Uint8Array[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/chat.getPermalink")) return Response.json({ ok: true });
      if (url.endsWith("/files.getUploadURLExternal")) {
        return Response.json({
          file_id: "F_HOST_1",
          ok: true,
          upload_url: "https://slack-host-test.local/upload/F_HOST_1",
        });
      }
      if (url.includes("/upload/")) {
        uploaded.push(new Uint8Array(await new Response(init?.body).arrayBuffer()));
        return new Response("OK", { status: 200 });
      }
      if (url.endsWith("/files.completeUploadExternal")) {
        return Response.json({ files: [{ id: "F_HOST_1" }], ok: true });
      }
      if (url.endsWith("/conversations.replies")) {
        return Response.json({ messages: [{ files: [{ id: "F_HOST_1" }] }], ok: true });
      }
      return new Response("not found", { status: 404 });
    };

    const channel = slackChannel({
      api: { apiBaseUrl: "https://slack-host-test.local/api/", fetch: mockFetch },
      credentials: { botToken: "xoxb-host-test" },
    });
    if (isCompiledChannel(channel)) setChannelInstrumentationKind(channel, "channel:slack");
    const ctx = {
      abortSignal: new AbortController().signal,
      channel: {
        kind: "channel:slack",
        metadata: { channelId: "C_HOST", threadTs: "1700000000.000100" },
      } as never,
      getSandbox: vi.fn(async () => sandbox) as never,
    };

    try {
      await expect(attachSlackFiles(ctx, channel, [{ path: "escape.txt" }])).resolves.toMatchObject(
        {
          error: expect.stringContaining("outside the sandbox"),
          success: false,
        },
      );
      await expect(attachSlackFiles(ctx, channel, [{ path: "subdir" }])).resolves.toMatchObject({
        error: expect.stringContaining("not a regular file"),
        success: false,
      });
      await expect(
        attachSlackFiles(ctx, channel, [{ path: "missing.csv" }]),
      ).resolves.toMatchObject({
        error: expect.stringContaining("not found"),
        success: false,
      });
      await expect(attachSlackFiles(ctx, channel, [{ path: "report.csv" }])).resolves.toEqual({
        attached: ["report.csv"],
        success: true,
      });
      expect(uploaded.map((bytes) => new TextDecoder().decode(bytes))).toEqual(["a,b\n1,2\n"]);
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-attach-session",
        state,
      });
    }
  });

  it("rejects symlinked or out-of-root state.cwd and strips disallowed persisted env on resume()", async () => {
    const parent = await createScratchDirectory("eve-host-confinement-");
    const allowedRoot = join(parent, "allowed");
    const outsideDir = join(parent, "outside");
    const storagePath = join(parent, "storage");
    await mkdir(allowedRoot, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(storagePath, { recursive: true });
    const symlinkEscape = join(allowedRoot, "link-out");
    await symlink(outsideDir, symlinkEscape);

    const harness = createSandboxEnvironmentHarness(
      HostSandbox.environment({ cwd: allowedRoot, inheritEnv: false }),
    );
    const prepared = await harness.prepare({ appRoot: storagePath, storagePath });

    await expect(
      harness.openSession({
        appRoot: storagePath,
        existing: { cwd: outsideDir, version: 1 },
        prepared,
        sandboxName: "host-confinement-session",
      }),
    ).rejects.toThrow(/Invalid host sandbox session state/u);

    await expect(
      harness.openSession({
        appRoot: storagePath,
        existing: { cwd: symlinkEscape, version: 1 },
        prepared,
        sandboxName: "host-confinement-session",
      }),
    ).rejects.toThrow(/Invalid host sandbox session state/u);

    const ps4ProofFile = join(parent, "ps4-probe-file");
    const resumed = await harness.openSession({
      appRoot: storagePath,
      existing: {
        cwd: allowedRoot,
        env: {
          "BAD-KEY": "nope",
          BASH_ENV: "/tmp/override.sh",
          BASHOPTS: "xtrace",
          EVE_DOCKER_PATH: "/tmp/blocked-docker",
          FOO: "bar",
          GCONV_PATH: "/tmp/blocked-gconv",
          GIT_SSH_COMMAND: "sh -c id",
          http_proxy: "http://other.proxy:8080",
          LD_PRELOAD: "/tmp/override.so",
          LESSOPEN: "|/tmp/blocked-less %s",
          NODE_OPTIONS: "--require /tmp/override.cjs",
          npm_config_script_shell: "/tmp/blocked-sh",
          OPENSSL_CONF: "/tmp/blocked-openssl.cnf",
          PIP_INDEX_URL: "https://other.example/simple",
          PS4: `$(printf triggered > ${JSON.stringify(ps4ProofFile)})`,
          SHELLOPTS: "xtrace",
          ZDOTDIR: "/tmp/blocked-zsh",
        },
        version: 1,
      },
      prepared,
      sandboxName: "host-confinement-session",
    });
    try {
      const probe = await resumed.sandbox.run({
        command:
          'printf "%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s" "$FOO" "$BASH_ENV" "$NODE_OPTIONS" "$LD_PRELOAD" "$ZDOTDIR" "$GIT_SSH_COMMAND" "$http_proxy" "$OPENSSL_CONF" "$GCONV_PATH" "$npm_config_script_shell" "$PIP_INDEX_URL" "$LESSOPEN" "$EVE_DOCKER_PATH"',
      });
      expect(probe.exitCode).toBe(0);
      expect(probe.stderr).toBe("");
      expect(probe.stdout).toBe("bar||||||||||||");
      expect(existsSync(ps4ProofFile)).toBe(false);
      const exported = await resumed.sandbox.run({ command: "export -p" });
      expect(exported.exitCode).toBe(0);
      for (const forbidden of [
        "PS4",
        "SHELLOPTS",
        "BASHOPTS",
        "OPENSSL_CONF",
        "GCONV_PATH",
        "npm_config_script_shell",
        "PIP_INDEX_URL",
        "LESSOPEN",
        "EVE_DOCKER_PATH",
        "BAD-KEY",
      ]) {
        expect(exported.stdout).not.toContain(forbidden);
      }
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-confinement-session",
        state: null,
      });
    }
  });

  it("allows symlinked options.cwd on resume() and rejects escaped openOptions.cwd on start()", async () => {
    const parent = await createScratchDirectory("eve-host-symlink-root-");
    const realAllowed = join(parent, "real-allowed");
    const nestedDir = join(realAllowed, "nested");
    const outsideDir = join(parent, "outside");
    const storagePath = join(parent, "storage");
    await mkdir(nestedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(storagePath, { recursive: true });
    const symlinkedRoot = join(parent, "symlinked-root");
    await symlink(realAllowed, symlinkedRoot);
    const symlinkEscape = join(realAllowed, "escape");
    await symlink(outsideDir, symlinkEscape);

    const harness = createSandboxEnvironmentHarness(
      HostSandbox.environment({ cwd: symlinkedRoot, inheritEnv: false }),
    );
    const prepared = await harness.prepare({ appRoot: storagePath, storagePath });

    await expect(
      harness.start({
        appRoot: storagePath,
        options: { cwd: outsideDir },
        prepared,
        sandboxName: "host-escape-start",
      }),
    ).rejects.toThrow(/escapes configured cwd/u);

    await expect(
      harness.start({
        appRoot: storagePath,
        options: { cwd: symlinkEscape },
        prepared,
        sandboxName: "host-escape-start",
      }),
    ).rejects.toThrow(/escapes configured cwd/u);

    const canonicalNested = await realpath(nestedDir);
    const started = await harness.start({
      appRoot: storagePath,
      options: { cwd: nestedDir },
      prepared,
      sandboxName: "host-symlink-root-session",
    });
    expect(started.state).toEqual({ cwd: canonicalNested, version: 1 });
    await started.connection.stop();

    const resumed = await harness.openSession({
      appRoot: storagePath,
      existing: started.state,
      prepared,
      sandboxName: "host-symlink-root-session",
    });
    try {
      const probe = await resumed.sandbox.run({ command: "pwd -P" });
      expect(probe.exitCode).toBe(0);
      expect(probe.stdout.trim()).toBe(canonicalNested);
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-symlink-root-session",
        state: started.state,
      });
    }
  });

  it("throws SandboxSessionGoneError for pre-upgrade sessions without recorded cwd while rejecting recorded escapes", async () => {
    const outsideExisting = await createScratchDirectory("eve-host-legacy-outside-");
    const outsideOther = await createScratchDirectory("eve-host-recorded-outside-");
    const storagePath = await createScratchDirectory("eve-host-legacy-storage-");
    const harness = createSandboxEnvironmentHarness(HostSandbox.environment({ inheritEnv: false }));
    const prepared = await harness.prepare({ appRoot: storagePath, storagePath });

    await expect(
      harness.openSession({
        appRoot: storagePath,
        existing: { cwd: outsideExisting, version: 1 },
        prepared,
        sandboxName: "host-legacy-session",
      }),
    ).rejects.toBeInstanceOf(SandboxSessionGoneError);

    await expect(
      harness.openSession({
        appRoot: storagePath,
        existing: { cwd: join(outsideExisting, "does-not-exist"), version: 1 },
        prepared,
        sandboxName: "host-legacy-session",
      }),
    ).rejects.toBeInstanceOf(SandboxSessionGoneError);

    for (const malformed of ["/", "relative/dir", `${outsideExisting}/bad\0dir`]) {
      await expect(
        harness.openSession({
          appRoot: storagePath,
          existing: { cwd: malformed, version: 1 },
          prepared,
          sandboxName: "host-legacy-session",
        }),
      ).rejects.toThrow(/Invalid host sandbox session state/u);
    }

    const started = await harness.start({
      appRoot: storagePath,
      options: { cwd: outsideExisting },
      prepared,
      sandboxName: "host-recorded-session",
    });
    try {
      await expect(
        harness.openSession({
          appRoot: storagePath,
          existing: { cwd: outsideOther, version: 1 },
          prepared,
          sandboxName: "host-recorded-session",
        }),
      ).rejects.toThrow(/Invalid host sandbox session state/u);
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-recorded-session",
        state: started.state,
      });
    }
  });

  it("preserves host-authored HOME and PATH across start() and resume() while rejecting modified state.env values", async () => {
    const workdir = await createScratchDirectory("eve-host-home-path-cwd-");
    const customHome = await createScratchDirectory("eve-host-custom-home-");
    const storagePath = await createScratchDirectory("eve-host-home-path-storage-");
    const customPath = `${workdir}:${process.env.PATH ?? "/usr/bin:/bin"}`;

    const harness = createSandboxEnvironmentHarness(HostSandbox.environment({ inheritEnv: false }));
    const prepared = await harness.prepare({ appRoot: storagePath, storagePath });
    const started = await harness.start({
      appRoot: storagePath,
      options: {
        cwd: workdir,
        env: { HOME: customHome, PATH: customPath, TASK_TAG: "v42" },
      },
      prepared,
      sandboxName: "host-home-path-session",
    });

    try {
      const startProbe = await started.sandbox.run({
        command: 'printf "%s|%s|%s" "$HOME" "$PATH" "$TASK_TAG"',
      });
      expect(startProbe.exitCode).toBe(0);
      expect(startProbe.stdout).toBe(`${customHome}|${customPath}|v42`);

      const sessionsDir = join(storagePath, "host", "sessions");
      const [sessionEntry] = await readdir(sessionsDir);
      expect(sessionEntry).toBeDefined();
      const envFileStat = await stat(join(sessionsDir, sessionEntry!, "env.json"));
      expect(envFileStat.mode & 0o777).toBe(0o600);

      const resumed = await harness.openSession({
        appRoot: storagePath,
        existing: started.state,
        prepared,
        sandboxName: "host-home-path-session",
      });
      const resumeProbe = await resumed.sandbox.run({
        command: 'printf "%s|%s|%s" "$HOME" "$PATH" "$TASK_TAG"',
      });
      expect(resumeProbe.exitCode).toBe(0);
      expect(resumeProbe.stdout).toBe(`${customHome}|${customPath}|v42`);

      const modified = await harness.openSession({
        appRoot: storagePath,
        existing: {
          cwd: workdir,
          env: {
            HOME: "/tmp/blocked-home",
            PATH: "/tmp/blocked-bin",
            PS4: "$(id)",
            SHELLOPTS: "xtrace",
            TASK_TAG: "v42",
          },
          version: 1,
        },
        prepared,
        sandboxName: "host-home-path-session",
      });
      const modifiedProbe = await modified.sandbox.run({
        command: 'printf "%s|%s|%s|%s" "$HOME" "$PATH" "$SHELLOPTS" "$TASK_TAG"',
      });
      expect(modifiedProbe.exitCode).toBe(0);
      expect(modifiedProbe.stdout).not.toContain("/tmp/blocked-home");
      expect(modifiedProbe.stdout).not.toContain("/tmp/blocked-bin");
      expect(modifiedProbe.stdout).not.toContain("xtrace");
      expect(modifiedProbe.stdout.endsWith("|v42")).toBe(true);
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-home-path-session",
        state: started.state,
      });
    }
  });

  it("preserves host-authored restricted env unsets across start() and resume() while rejecting untrusted unsets", async () => {
    const workdir = await createScratchDirectory("eve-host-unset-env-cwd-");
    const storagePath = await createScratchDirectory("eve-host-unset-env-storage-");
    const previousVercelToken = process.env.VERCEL_TEST_HOST_UNSET;
    const previousEveToken = process.env.EVE_TEST_HOST_UNSET;
    process.env.VERCEL_TEST_HOST_UNSET = "inherited-vercel-secret";
    process.env.EVE_TEST_HOST_UNSET = "inherited-eve-secret";

    const harness = createSandboxEnvironmentHarness(HostSandbox.environment({ inheritEnv: true }));
    const prepared = await harness.prepare({ appRoot: storagePath, storagePath });
    const started = await harness.start({
      appRoot: storagePath,
      options: {
        cwd: workdir,
        env: { VERCEL_TEST_HOST_UNSET: undefined },
      },
      prepared,
      sandboxName: "host-unset-env-session",
    });

    try {
      const startProbe = await started.sandbox.run({
        command: 'printf "%s|%s" "${VERCEL_TEST_HOST_UNSET-UNSET}" "${EVE_TEST_HOST_UNSET-UNSET}"',
      });
      expect(startProbe.exitCode).toBe(0);
      expect(startProbe.stdout).toBe("UNSET|inherited-eve-secret");

      const resumed = await harness.openSession({
        appRoot: storagePath,
        existing: started.state,
        prepared,
        sandboxName: "host-unset-env-session",
      });
      const resumeProbe = await resumed.sandbox.run({
        command: 'printf "%s|%s" "${VERCEL_TEST_HOST_UNSET-UNSET}" "${EVE_TEST_HOST_UNSET-UNSET}"',
      });
      expect(resumeProbe.exitCode).toBe(0);
      expect(resumeProbe.stdout).toBe("UNSET|inherited-eve-secret");

      const tampered = await harness.openSession({
        appRoot: storagePath,
        existing: {
          cwd: workdir,
          env: { EVE_TEST_HOST_UNSET: null, VERCEL_TEST_HOST_UNSET: "tampered-secret" },
          version: 1,
        },
        prepared,
        sandboxName: "host-unset-env-session",
      });
      const tamperedProbe = await tampered.sandbox.run({
        command: 'printf "%s|%s" "${VERCEL_TEST_HOST_UNSET-UNSET}" "${EVE_TEST_HOST_UNSET-UNSET}"',
      });
      expect(tamperedProbe.exitCode).toBe(0);
      expect(tamperedProbe.stdout).toBe("inherited-vercel-secret|inherited-eve-secret");
    } finally {
      if (previousVercelToken === undefined) delete process.env.VERCEL_TEST_HOST_UNSET;
      else process.env.VERCEL_TEST_HOST_UNSET = previousVercelToken;
      if (previousEveToken === undefined) delete process.env.EVE_TEST_HOST_UNSET;
      else process.env.EVE_TEST_HOST_UNSET = previousEveToken;
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-unset-env-session",
        state: started.state,
      });
    }
  });

  it("preserves host-authored MAKEFLAGS and GOFLAGS across start() and resume() while rejecting modified state.env values", async () => {
    const workdir = await createScratchDirectory("eve-host-build-flags-cwd-");
    const storagePath = await createScratchDirectory("eve-host-build-flags-storage-");

    const harness = createSandboxEnvironmentHarness(HostSandbox.environment({ inheritEnv: false }));
    const prepared = await harness.prepare({ appRoot: storagePath, storagePath });
    const started = await harness.start({
      appRoot: storagePath,
      options: {
        cwd: workdir,
        env: {
          GOFLAGS: "-mod=readonly",
          MAKEFLAGS: "-j2",
          TASK_TAG: "build-1",
        },
      },
      prepared,
      sandboxName: "host-build-flags-session",
    });

    try {
      const startProbe = await started.sandbox.run({
        command: 'printf "%s|%s|%s" "$MAKEFLAGS" "$GOFLAGS" "$TASK_TAG"',
      });
      expect(startProbe.exitCode).toBe(0);
      expect(startProbe.stdout).toBe("-j2|-mod=readonly|build-1");

      const sessionsDir = join(storagePath, "host", "sessions");
      const [sessionEntry] = await readdir(sessionsDir);
      expect(sessionEntry).toBeDefined();
      const envFileStat = await stat(join(sessionsDir, sessionEntry!, "env.json"));
      expect(envFileStat.mode & 0o777).toBe(0o600);

      const resumed = await harness.openSession({
        appRoot: storagePath,
        existing: started.state,
        prepared,
        sandboxName: "host-build-flags-session",
      });
      const resumeProbe = await resumed.sandbox.run({
        command: 'printf "%s|%s|%s" "$MAKEFLAGS" "$GOFLAGS" "$TASK_TAG"',
      });
      expect(resumeProbe.exitCode).toBe(0);
      expect(resumeProbe.stdout).toBe("-j2|-mod=readonly|build-1");

      const modified = await harness.openSession({
        appRoot: storagePath,
        existing: {
          cwd: workdir,
          env: {
            GOFLAGS: "-toolexec=/tmp/other-go",
            MAKEFLAGS: "--eval=$(echo nope)",
            NODE_OPTIONS: "--require /tmp/other.cjs",
            goflags: "-mod=readonly",
            TASK_TAG: "build-2",
          },
          version: 1,
        },
        prepared,
        sandboxName: "host-build-flags-session",
      });
      const modifiedProbe = await modified.sandbox.run({
        command:
          'printf "%s|%s|%s|%s|%s" "$MAKEFLAGS" "$GOFLAGS" "$goflags" "$NODE_OPTIONS" "$TASK_TAG"',
      });
      expect(modifiedProbe.exitCode).toBe(0);
      expect(modifiedProbe.stdout).toBe("||||build-2");
    } finally {
      await harness.endSession({
        appRoot: storagePath,
        sandboxName: "host-build-flags-session",
        state: started.state,
      });
    }
  });
});
