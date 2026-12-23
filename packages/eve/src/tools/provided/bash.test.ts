import { afterEach, describe, expect, it, vi } from "vitest";

import { coreHost } from "#context/core-host.js";
import { SandboxKey } from "#context/keys.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import { BASH_MAX_YIELD_SECONDS, BASH_YIELD_SECONDS } from "#sandbox/runtime/bash.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { toolOutputContext } from "#testing/tool-output-context.js";
import { bash, createBashTool, type BashToolOutput } from "./bash.js";

const finished: BashToolOutput = {
  exitCode: 1,
  status: "completed",
  stderr: "FAIL parser_test.go",
  stdout: "ok   compiler\n",
  truncated: false,
};

const RUNNING_NOTE = "The command is still running after 60 seconds as process group 42.";

describe("bash model output", () => {
  it.each<{ name: string; output: unknown; expected: unknown }>([
    {
      name: "a failed command's streams, then its exit code, as an error",
      output: finished,
      expected: {
        type: "error-text",
        value: "ok   compiler\n\n[stderr]\nFAIL parser_test.go\n[exit code: 1]",
      },
    },
    {
      name: "a successful command's output without an exit code",
      output: { exitCode: 0, status: "completed", stderr: "", stdout: "ok\n", truncated: false },
      expected: { type: "text", value: "ok\n" },
    },
    {
      name: "(no output) when a successful command printed nothing",
      output: { exitCode: 0, status: "completed", stderr: "", stdout: "", truncated: false },
      expected: { type: "text", value: "(no output)" },
    },
    {
      name: "stderr alone when stdout is empty",
      output: {
        exitCode: 127,
        status: "completed",
        stderr: "gofmt: not found\n",
        stdout: "",
        truncated: false,
      },
      expected: { type: "error-text", value: "[stderr]\ngofmt: not found\n[exit code: 127]" },
    },
    {
      name: "a running command's output so far, then how to check on it",
      output: {
        message: RUNNING_NOTE,
        outputDirectory: "/tmp/.eve/jobs/3f9a1c2e",
        pid: 42,
        status: "running",
        stderr: "go: downloading golang.org/x/mod\n",
        stdout: '{"suite": "go test"}\n',
        truncated: false,
      },
      expected: {
        type: "text",
        value: `{"suite": "go test"}\n\n[stderr]\ngo: downloading golang.org/x/mod\n${RUNNING_NOTE}`,
      },
    },
    {
      name: "JSON for a result a wrapper extended with its own fields",
      output: { ...finished, hint: "rerun with -v" },
      expected: { type: "json", value: { ...finished, hint: "rerun with -v" } },
    },
    {
      name: "JSON for a stream-shaped value without a status",
      output: { approved: false, stderr: "", stdout: "ok" },
      expected: { type: "json", value: { approved: false, stderr: "", stdout: "ok" } },
    },
    {
      name: "text for a string a wrapper returns",
      output: "Command blocked by policy.",
      expected: { type: "text", value: "Command blocked by policy." },
    },
  ])("shows $name", async ({ output, expected }) => {
    expect(
      await bash.toModelOutput!(output as BashToolOutput, toolOutputContext("bash", "call_1")),
    ).toEqual(expected);
  });
});

function createSlowFakeSandbox() {
  const runCommands: string[] = [];
  const sandbox = {
    spawn: async () => ({
      kill: async () => {},
      pid: 4242,
      stderr: new ReadableStream({ start() {} }),
      stdout: new ReadableStream({ start() {} }),
      wait: () => new Promise<{ exitCode: number }>(() => {}),
    }),
    run: async ({ command }: { readonly command: string }) => {
      runCommands.push(command);
      const poll = /eve-bash-poll:[a-f0-9]+/.exec(command)?.[0];
      if (poll !== undefined) {
        return { exitCode: 0, stderr: "", stdout: `${poll} running\n` };
      }
      const marker = /eve-bash:[a-f0-9]+/.exec(command)?.[0];
      if (marker !== undefined) {
        return { exitCode: 0, stderr: "", stdout: `${marker} 4242 8 0\nworking\n` };
      }
      return { exitCode: 0, stderr: "", stdout: "" };
    },
  };
  return { runCommands, sandbox };
}

describe("bash timeout mode", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const specOf = (tool: typeof bash) => {
    const reg = registrationOf(tool);
    if (reg?.kind !== "durable" || !reg.spec) throw new Error("Expected resumable bash tool.");
    return reg.spec;
  };

  it("kills commands on expiry when an explicit timeout <= 120s is passed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { runCommands, sandbox } = createSlowFakeSandbox();
    const ctx = {
      callId: "c1",
      getSandbox: async () => sandbox,
      now: () => 1_000,
      signal: new AbortController().signal,
      toolDirectory: { descriptions: {}, names: [] },
    } as never;

    const pending = Promise.resolve(
      specOf(bash).start({ command: "sleep 300", timeout: BASH_MAX_YIELD_SECONDS }, ctx),
    );
    await vi.advanceTimersByTimeAsync(BASH_MAX_YIELD_SECONDS * 1000);
    const result = await pending;

    expect(result).toMatchObject({
      done: { exitCode: 124, status: "completed", stdout: "working\n" },
    });
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
  });

  it.each([
    { timeout: undefined, waitSeconds: BASH_YIELD_SECONDS },
    { timeout: BASH_MAX_YIELD_SECONDS + 1, waitSeconds: BASH_MAX_YIELD_SECONDS },
  ])(
    "detaches still-running commands when timeout=$timeout and kills on onCancel",
    async ({ timeout, waitSeconds }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { runCommands, sandbox } = createSlowFakeSandbox();
      const ctx = {
        callId: "c2",
        getSandbox: async () => sandbox,
        now: () => 1_000,
        signal: new AbortController().signal,
        toolDirectory: { descriptions: {}, names: [] },
      } as never;
      const input = { command: "sleep 300", ...(timeout !== undefined && { timeout }) };
      const spec = specOf(bash);

      const pending = Promise.resolve(spec.start(input, ctx));
      await vi.advanceTimersByTimeAsync(waitSeconds * 1000);
      const tr = await pending;
      expect("detach" in tr).toBe(true);
      if (!("detach" in tr)) return;
      expect(tr.detach.receipt).toMatch(/^Started task c2\./u);
      expect(tr.detach.receipt).toMatch(/output in \/tmp\/\.eve\/jobs\//u);
      expect(tr.detach.state).toMatchObject({ pid: 4242 });
      expect(tr.detach.wait).toEqual({ wakeAt: 3_000 });
      await spec.onCancel?.(tr.detach.state, ctx);
      expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
    },
  );

  it("lets createBashTool configure a shorter background yield without altering explicit kill timeouts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { runCommands, sandbox } = createSlowFakeSandbox();
    const ctx = {
      callId: "c3",
      getSandbox: async () => sandbox,
      now: () => 1_000,
      signal: new AbortController().signal,
      toolDirectory: { descriptions: {}, names: [] },
    } as never;
    const fastBash = createBashTool({ yieldSeconds: 10 });
    const spec = specOf(fastBash);

    expect(fastBash.description).toContain("wait up to 10s");

    const detachedPending = Promise.resolve(spec.start({ command: "sleep 300" }, ctx));
    await vi.advanceTimersByTimeAsync(10_000);
    const detached = await detachedPending;
    expect("detach" in detached).toBe(true);
    if ("detach" in detached) {
      await spec.onCancel?.(detached.detach.state, ctx);
    }

    const killedPending = Promise.resolve(spec.start({ command: "sleep 300", timeout: 30 }, ctx));
    await vi.advanceTimersByTimeAsync(30_000);
    const killed = await killedPending;
    expect(killed).toMatchObject({
      done: { exitCode: 124, status: "completed", stdout: "working\n" },
    });
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
  });

  it("promotes a slow bash call to a task with Started task receipt, runs a follow-up bash, and stops via eve__task_cancel", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { runCommands, sandbox } = createSlowFakeSandbox();
    const origSpawn = sandbox.spawn.bind(sandbox);
    let clock = 1_000;
    sandbox.spawn = async (opts?: { readonly command?: string }) => {
      if (opts?.command?.includes("tail -n 1")) {
        clock += 2_500;
        return {
          kill: async () => {},
          pid: 4243,
          stderr: new ReadableStream({
            start(c) {
              c.close();
            },
          }),
          stdout: new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("indexed batch 3\n"));
              c.close();
            },
          }),
          wait: async () => ({ exitCode: 0 }),
        };
      }
      return await origSpawn();
    };
    const seenEvents: Array<{ readonly data?: Record<string, unknown>; readonly type: string }> =
      [];
    const scripted = createScriptedModel((opts, n) => {
      const prompt = JSON.stringify(opts.prompt);
      if (n === 1) {
        return { toolCall: { id: "bg-bash-1", input: { command: "sleep 300" }, name: "bash" } };
      }
      if (n === 2) {
        const taskId = /Started task (\S+?)\./u.exec(prompt)?.[1];
        const dir = /output in ([^)\s]+)/u.exec(prompt)?.[1];
        expect(taskId).toBe("bg-bash-1");
        expect(dir).toBeTruthy();
        return {
          toolCall: {
            id: "tail-1",
            input: { command: `tail -n 1 ${dir}/stdout` },
            name: "bash",
          },
        };
      }
      if (n === 3) {
        expect(prompt).toContain("indexed batch 3");
        return {
          toolCall: {
            id: "cancel-1",
            input: { taskId: "bg-bash-1" },
            name: "eve__task_cancel",
          },
        };
      }
      return "index job stopped";
    });
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash and cancel it.",
        model: scripted.model,
        name: "bash-bg-lifecycle",
        tools: { bash: createBashTool({ yieldSeconds: 1 }) },
      },
      hostPorts: {
        ...coreHost(),
        host: {
          ...coreHost().host,
          stepLifecycle: {
            openStep: async ({ ctx, session: stepSession }) => {
              ctx.setVirtualContext(SandboxKey, { get: async () => sandbox as never } as never);
              return { session: stepSession };
            },
          },
        },
      },
      now: () => clock,
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) {
            seenEvents.push({ data: frame.data as Record<string, unknown>, type: frame.type });
          }
        }
      },
      storage: memory(),
    });

    const pending = session.send("Start slow index job.");
    await vi.advanceTimersByTimeAsync(1_500);
    const done = await pending;
    expect(done.settledTurn?.output).toBe("index job stopped");
    expect(
      seenEvents.some(
        (e) =>
          e.type === "task.started" && e.data?.name === "bash" && e.data?.taskId === "bg-bash-1",
      ),
    ).toBe(true);
    expect(
      seenEvents.some(
        (e) =>
          e.type === "task.ended" &&
          e.data?.outcome === "cancelled" &&
          e.data?.taskId === "bg-bash-1",
      ),
    ).toBe(true);
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
  });

  it("kills a detached bash job and settles with a timeout error after 30 minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { runCommands, sandbox } = createSlowFakeSandbox();
    let clock = 10_000;
    const prompts: string[] = [];
    const seenEvents: Array<{ readonly data?: Record<string, unknown>; readonly type: string }> =
      [];
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: { id: "bg-timeout-1", input: { command: "sleep 9999" }, name: "bash" },
            };
          }
          return n === 2 ? "Started." : "Timed out.";
        }).model,
        name: "bash-bg-timeout",
        tools: { bash: createBashTool({ yieldSeconds: 1 }) },
      },
      hostPorts: {
        ...coreHost(),
        host: {
          ...coreHost().host,
          stepLifecycle: {
            openStep: async ({ ctx, session: stepSession }) => {
              ctx.setVirtualContext(SandboxKey, { get: async () => sandbox as never } as never);
              return { session: stepSession };
            },
          },
        },
      },
      now: () => clock,
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) {
            seenEvents.push({ data: frame.data as Record<string, unknown>, type: frame.type });
          }
        }
      },
      storage: memory(),
    });

    const sending = session.send("Start long command.");
    await vi.advanceTimersByTimeAsync(1_500);
    const started = await sending;
    vi.useRealTimers();
    expect(started.status).toBe("parked");
    expect(started.settledTurn).toBeUndefined();

    clock += 29 * 60_000 + 58_000;
    const beforeDeadline = await session.wake();
    expect(beforeDeadline?.status).toBe("parked");
    expect(beforeDeadline?.wakeAt).toBe(10_000 + 30 * 60_000);
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(false);

    clock = 10_000 + 30 * 60_000;
    const afterDeadline = await session.wake();
    expect(afterDeadline?.status).toBe("idle");
    expect(afterDeadline?.settledTurn?.output).toBe("Timed out.");
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
    expect(
      seenEvents.some(
        (e) =>
          e.type === "task.ended" &&
          e.data?.taskId === "bg-timeout-1" &&
          e.data?.outcome === "failed",
      ),
    ).toBe(true);
    expect(prompts.at(-1)).toContain("Command timed out after 30 minutes and was killed.");
    expect(prompts.at(-1)).toContain("[exit code: 124]");
  });
});
