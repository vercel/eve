import { afterEach, describe, expect, it, vi } from "vitest";

import { coreHost } from "#context/core-host.js";
import { SandboxKey, SteeredByKey } from "#context/keys.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import { readTurnState } from "#harness/session-machine/state.js";
import { parseSessionRecord, sessionStorageKey } from "#hosts/fenced/session-record.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import {
  BASH_MAX_YIELD_SECONDS,
  BASH_YIELD_SECONDS,
  getBashExecutionMetadata,
  withBashExecutionMetadata,
} from "#sandbox/runtime/bash.js";
import {
  defineHarness,
  type HarnessSteerWorkContext,
  type SteerWorkDecision,
} from "#shared/harness-definition.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { withAuthPorts } from "#testing/core-session.js";
import { toolOutputContext } from "#testing/tool-output-context.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import { askQuestion } from "./ask-question.js";
import {
  bash,
  BASH_GUIDANCE_REVISION,
  BASH_INPUT_SCHEMA,
  BASH_OUTPUT_SCHEMA,
  BASH_QUOTING_GUIDANCE,
  createBashTool,
  type BashToolOutput,
} from "./bash.js";
import { sleep } from "./sleep.js";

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

  it("exposes vanilla { command, timeout? } schema and verbatim asec.guidance.v1 quoting guidance (ASEC-T06, ASEC-T07)", () => {
    expect(BASH_GUIDANCE_REVISION).toBe("asec.guidance.v1");
    const jsonSchema = BASH_INPUT_SCHEMA["~standard"].jsonSchema.input({
      target: "draft-2020-12",
    }) as {
      additionalProperties?: unknown;
      properties: Record<string, unknown>;
      required?: unknown;
      type?: unknown;
    };
    expect(jsonSchema).toMatchObject({
      additionalProperties: false,
      required: ["command"],
      type: "object",
    });
    expect(Object.keys(jsonSchema.properties).sort()).toEqual(["command", "timeout"]);
    expect(
      "issues" in BASH_INPUT_SCHEMA["~standard"].validate({ command: "echo ok", timeout: 10 }),
    ).toBe(false);
    for (const extra of ["args", "env", "files", "outputFile", "mergeStderr"]) {
      expect(
        "issues" in BASH_INPUT_SCHEMA["~standard"].validate({ command: "echo ok", [extra]: "x" }),
      ).toBe(true);
    }
    expect(bash.description).toContain(BASH_QUOTING_GUIDANCE);
    expect(bash.description).toContain("$OUT_1");
    expect(bash.description).toContain("[stages: ...]");
    expect(bash.description).not.toContain("then any stderr under `[stderr]`");
    expect(
      BASH_OUTPUT_SCHEMA["~standard"].jsonSchema.output({ target: "draft-2020-12" }),
    ).toBeDefined();
  });

  it("renders [stages: ...] and timeout clamping notices from internal metadata without breaking BASH_OUTPUT_SCHEMA wire keys", async () => {
    const withStages: BashToolOutput = withBashExecutionMetadata(
      { exitCode: 0, status: "completed", stderr: "", stdout: "rows\n", truncated: false },
      {
        disposition: "background",
        effectiveWaitSeconds: 120,
        pipestatus: [2, 0],
        timedOut: false,
        timeoutClamped: false,
      },
    );
    expect(Object.keys(withStages).sort()).toEqual([
      "exitCode",
      "status",
      "stderr",
      "stdout",
      "truncated",
    ]);
    expect(await bash.toModelOutput!(withStages, toolOutputContext("bash", "c_stages"))).toEqual({
      type: "text",
      value: "rows\n[stages: 2 | 0]",
    });

    const sigpipeSuppressed: BashToolOutput = withBashExecutionMetadata(
      { exitCode: 0, status: "completed", stderr: "", stdout: "top\n", truncated: false },
      {
        disposition: "background",
        effectiveWaitSeconds: 120,
        pipestatus: [141, 0],
        timedOut: false,
        timeoutClamped: false,
      },
    );
    expect(
      await bash.toModelOutput!(sigpipeSuppressed, toolOutputContext("bash", "c_141")),
    ).toEqual({
      type: "text",
      value: "top\n",
    });

    const earlyClampedMs: BashToolOutput = withBashExecutionMetadata(
      { exitCode: 0, status: "completed", stderr: "", stdout: "done\n", truncated: false },
      {
        disposition: "background",
        effectiveWaitSeconds: 30,
        pipestatus: null,
        requestedTimeoutSeconds: 120000,
        timedOut: false,
        timeoutClamped: true,
      },
    );
    const earlyRendered = await bash.toModelOutput!(
      earlyClampedMs,
      toolOutputContext("bash", "c_clamp_early"),
    );
    expect(earlyRendered).toMatchObject({ type: "text" });
    if (earlyRendered.type === "text") {
      expect(earlyRendered.value).toContain("timeout is in seconds, not milliseconds");
      expect(earlyRendered.value).toContain("effective foreground wait is 30s");
      expect(earlyRendered.value).not.toContain("continued in background");
    }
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
      const timeout = /eve-bash-timeout:[a-f0-9]+/.exec(command)?.[0];
      if (timeout !== undefined) {
        return { exitCode: 0, stderr: "", stdout: `${timeout} done 124 8 0 0 0 0 0 \nworking\n` };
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
      done: {
        exitCode: 124,
        status: "completed",
        stderr: "",
        stdout: "working\nCommand timed out after 120 seconds and was killed.\n",
      },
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
      done: {
        exitCode: 124,
        status: "completed",
        stderr: "",
        stdout: "working\nCommand timed out after 30 seconds and was killed.\n",
      },
    });
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
  });

  it("emits timeout clamping notices for timeout=300 and timeout=120000 without killing early (ASEC-T15, ASEC-T16)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { runCommands, sandbox } = createSlowFakeSandbox();
    const ctx = {
      callId: "c-clamp",
      getSandbox: async () => sandbox,
      now: () => 1_000,
      signal: new AbortController().signal,
      toolDirectory: { descriptions: {}, names: [] },
    } as never;
    const fastBash = createBashTool({ yieldSeconds: 30 });
    const spec = specOf(fastBash);

    const p300 = Promise.resolve(spec.start({ command: "sleep 300", timeout: 300 }, ctx));
    await vi.advanceTimersByTimeAsync(30_000);
    const r300 = await p300;
    expect("detach" in r300).toBe(true);
    if ("detach" in r300) {
      expect(r300.detach.receipt).toContain("waited 30s in foreground and continued in background");
      expect(r300.detach.receipt).not.toContain("not milliseconds");
      expect(getBashExecutionMetadata(r300.pendingOutput)).toMatchObject({
        disposition: "background",
        effectiveWaitSeconds: 30,
        requestedTimeoutSeconds: 300,
        timeoutClamped: true,
      });
    }
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(false);

    const pMs = Promise.resolve(spec.start({ command: "sleep 300", timeout: 120000 }, ctx));
    await vi.advanceTimersByTimeAsync(30_000);
    const rMs = await pMs;
    expect("detach" in rMs).toBe(true);
    if ("detach" in rMs) {
      expect(rMs.detach.receipt).toContain("timeout is in seconds, not milliseconds");
      expect(rMs.detach.receipt).toContain("waited 30s in foreground and continued in background");
      expect(getBashExecutionMetadata(rMs.pendingOutput)).toMatchObject({
        disposition: "background",
        effectiveWaitSeconds: 30,
        requestedTimeoutSeconds: 120000,
        timeoutClamped: true,
      });
    }
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(false);

    const pDefault = Promise.resolve(spec.start({ command: "sleep 300" }, ctx));
    await vi.advanceTimersByTimeAsync(30_000);
    const rDefault = await pDefault;
    expect("detach" in rDefault).toBe(true);
    if ("detach" in rDefault) {
      expect(rDefault.detach.receipt).not.toContain("[note: timeout=");
      expect(getBashExecutionMetadata(rDefault.pendingOutput)).toMatchObject({
        disposition: "background",
        effectiveWaitSeconds: 30,
        timeoutClamped: false,
      });
    }
  });

  it("preserves timeout clamping metadata when a yieldSignal-yielded job completes on resume before detaching", async () => {
    const yieldController = new AbortController();
    yieldController.abort();
    const sandbox = {
      run: async ({ command }: { readonly command: string }) => {
        const poll = /eve-bash-poll:[a-f0-9]+/.exec(command)?.[0];
        if (poll !== undefined) {
          return { exitCode: 0, stderr: "", stdout: `${poll} done 0 5 0 0 0 0 0 \ndone\n` };
        }
        const marker = /eve-bash:[a-f0-9]+/.exec(command)?.[0];
        if (marker !== undefined) {
          return { exitCode: 0, stderr: "", stdout: `${marker} 4242 0 0\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      spawn: async () => ({
        kill: async () => {},
        pid: 4242,
        stderr: new ReadableStream({ start() {} }),
        stdout: new ReadableStream({ start() {} }),
        wait: () => new Promise<{ exitCode: number }>(() => {}),
      }),
    };
    const fastBash = createBashTool({ yieldSeconds: 30 });
    const spec = specOf(fastBash);
    let clock = 1_000;
    const ctx = {
      callId: "c-yield-clamp",
      getSandbox: async () => sandbox,
      now: () => clock,
      signal: new AbortController().signal,
      toolDirectory: { descriptions: {}, names: [] },
      yieldSignal: yieldController.signal,
    } as never;

    const yielded = await spec.start({ command: "sleep 1", timeout: 120000 }, ctx);
    expect("wait" in yielded).toBe(true);
    if (!("wait" in yielded)) return;

    clock = 3_000;
    const resumed = await spec.resume(yielded.state, { kind: "wake", now: clock }, ctx);
    expect("done" in resumed).toBe(true);
    if (!("done" in resumed)) return;
    expect(getBashExecutionMetadata(resumed.done)).toMatchObject({
      disposition: "background",
      effectiveWaitSeconds: 30,
      requestedTimeoutSeconds: 120000,
      timeoutClamped: true,
    });
    const rendered = await fastBash.toModelOutput!(
      resumed.done,
      toolOutputContext("bash", "c-yield-clamp"),
    );
    expect(rendered).toMatchObject({ type: "text" });
    if (rendered.type === "text") {
      expect(rendered.value).toContain("timeout is in seconds, not milliseconds");
      expect(rendered.value).toContain("effective foreground wait is 30s");
      expect(rendered.value).not.toContain("continued in background");
    }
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

function createControllableBashSandbox() {
  const runCommands: string[] = [];
  let finished = false;
  let spawned = Promise.withResolvers<void>();
  let releaseSpawn = Promise.withResolvers<{ exitCode: number }>();
  const finish = () => {
    finished = true;
    releaseSpawn.resolve({ exitCode: 0 });
  };
  const sandbox = {
    spawn: async () => {
      spawned.resolve();
      return {
        kill: async () => {},
        pid: 4242,
        stderr: new ReadableStream({
          start(controller) {
            void releaseSpawn.promise.then(() => controller.close());
          },
        }),
        stdout: new ReadableStream({
          start(controller) {
            void releaseSpawn.promise.then(() => {
              controller.enqueue(new TextEncoder().encode("build ok\n"));
              controller.close();
            });
          },
        }),
        wait: () => releaseSpawn.promise,
      };
    },
    run: async ({ command }: { readonly command: string }) => {
      runCommands.push(command);
      const poll = /eve-bash-poll:[a-f0-9]+/.exec(command)?.[0];
      if (poll !== undefined) {
        if (!finished) return { exitCode: 0, stderr: "", stdout: `${poll} running\n` };
        return { exitCode: 0, stderr: "", stdout: `${poll} done 0 9 0 0\nbuild ok\n` };
      }
      const marker = /eve-bash:[a-f0-9]+/.exec(command)?.[0];
      if (marker !== undefined) {
        return { exitCode: 0, stderr: "", stdout: `${marker} 4242 8 0\nworking\n` };
      }
      return { exitCode: 0, stderr: "", stdout: "" };
    },
  };
  return { finish, runCommands, sandbox, spawned: spawned.promise };
}

const aliceAuth: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

const bobAuth: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "bob",
  principalType: "user",
};

describe("bash detach-on-steer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not arm yieldSignal or detach bash early when defaults are replaced without a steerWork stage", async () => {
    const { finish, runCommands, sandbox, spawned } = createControllableBashSandbox();
    const prompts: string[] = [];
    const seenEvents: string[] = [];
    const session = createCoreSession({
      agent: {
        harness: { replace: createBackgroundTasksHarness() },
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return { toolCall: { id: "bash-default-1", input: { command: "make" }, name: "bash" } };
          }
          return n === 2 ? "finished normally" : "handled steer";
        }).model,
        name: "bash-default-steer",
        tools: { bash: createBashTool({ yieldSeconds: 60 }) },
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
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) seenEvents.push(frame.type);
        }
      },
      storage: memory(),
    });

    const first = session.send("Run build", { auth: aliceAuth });
    await spawned;
    const steer = session.send("Quick question", { auth: aliceAuth });
    await Promise.resolve();
    expect(runCommands).toEqual([]);
    finish();
    const [firstResult, steerResult] = await Promise.all([first, steer]);

    expect(firstResult.status).toBe("idle");
    expect(steerResult.status).toBe("idle");
    expect(seenEvents).not.toContain("task.started");
    expect(prompts[1]).toContain("build ok");
  });

  it("yields mid-command without killing PID, evaluates steerWork with auth/cross-principal, detaches with pre-steer authSnapshot, and delivers task_result in held turn", async () => {
    const { finish, runCommands, sandbox, spawned } = createControllableBashSandbox();
    let clock = 10_000;
    const prompts: string[] = [];
    const steerContexts: HarnessSteerWorkContext[] = [];
    const observedSteeredByOnWake: (readonly SessionAuthContext[] | undefined)[] = [];
    const seenEvents: Array<{ readonly data?: Record<string, unknown>; readonly type: string }> =
      [];
    const steerHarness = defineHarness({
      steerWork: (ctx): SteerWorkDecision => {
        steerContexts.push(ctx);
        return "background";
      },
    });
    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), steerHarness]),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return { toolCall: { id: "bash-bg-1", input: { command: "make" }, name: "bash" } };
          }
          if (n === 2) return "I moved your build to background while answering Bob.";
          return "Build completed in background!";
        }).model,
        name: "bash-steer-bg",
        tools: { bash: createBashTool({ yieldSeconds: 60 }) },
      },
      hostPorts: {
        ...coreHost(),
        host: {
          ...coreHost().host,
          stepLifecycle: {
            openStep: async ({ ctx, session: stepSession }) => {
              ctx.setVirtualContext(SandboxKey, { get: async () => sandbox as never } as never);
              observedSteeredByOnWake.push(ctx.get(SteeredByKey));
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

    const first = session.send("Start build", { auth: aliceAuth });
    await spawned;
    clock += 500;
    const steer = session.send("Bob checking in", { auth: bobAuth, principalPolicy: "retain" });
    const [firstResult, steerResult] = await Promise.all([first, steer]);

    expect(firstResult.status).toBe("parked");
    expect(steerResult.status).toBe("parked");
    expect(steerContexts).toHaveLength(1);
    expect(steerContexts[0]).toMatchObject({
      callId: "bash-bg-1",
      canBackground: true,
      elapsedMs: 500,
      incomingAuth: bobAuth,
      isCrossPrincipal: true,
      kind: "resumable",
      toolName: "bash",
      workingTaskCount: 0,
    });
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(false);
    expect(
      seenEvents.some((e) => e.type === "task.started" && e.data?.taskId === "bash-bg-1"),
    ).toBe(true);
    expect(prompts[1]).toContain("Started task bash-bg-1");
    expect(prompts[1]).toContain("Bob checking in");

    const stored = await session.storage.get(sessionStorageKey(session.sessionId));
    const parsed = parseSessionRecord(stored!.value);
    const turnState = readTurnState(parsed.state);
    expect(turnState.detached).toHaveLength(1);
    expect(turnState.detached?.[0]?.task).toMatchObject({
      authSnapshot: { current: aliceAuth, initiator: aliceAuth },
      holdsTurn: true,
      status: "working",
      taskId: "bash-bg-1",
      taskKind: "tool",
      toolName: "bash",
      waitingOn: "timer",
    });

    finish();
    clock += 5_000;
    const woke = await session.wake();
    expect(woke?.status).toBe("idle");
    expect(woke?.settledTurn?.output).toBe("Build completed in background!");
    expect(prompts.at(-1)).toContain("<task_result");
    expect(prompts.at(-1)).toContain("build ok");
    expect(observedSteeredByOnWake.at(-1)).toEqual([bobAuth]);
  });

  it("keeps polling in foreground and settles normal BashToolOutput when steerWork returns keep", async () => {
    const { finish, runCommands, sandbox, spawned } = createControllableBashSandbox();
    let clock = 10_000;
    const prompts: string[] = [];
    const seenEvents: string[] = [];
    const steerHarness = defineHarness({
      steerWork: (ctx): SteerWorkDecision => (ctx.isCrossPrincipal ? "keep" : "background"),
    });
    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), steerHarness]),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return { toolCall: { id: "bash-keep-1", input: { command: "make" }, name: "bash" } };
          }
          return "done after foreground poll";
        }).model,
        name: "bash-steer-keep",
        tools: { bash: createBashTool({ yieldSeconds: 60 }) },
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
          for (const frame of publication) seenEvents.push(frame.type);
        }
      },
      storage: memory(),
    });

    const first = session.send("Start build", { auth: aliceAuth });
    await spawned;
    const steer = session.send("Bob message", { auth: bobAuth, principalPolicy: "retain" });
    const [firstResult, steerResult] = await Promise.all([first, steer]);

    expect(firstResult.status).toBe("parked");
    expect(steerResult.status).toBe("parked");
    expect(seenEvents).not.toContain("task.started");
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(false);

    finish();
    clock += 5_000;
    const woke = await session.wake();
    expect(woke?.status).toBe("idle");
    expect(woke?.settledTurn?.output).toBe("done after foreground poll");
    expect(prompts[1]).toContain("build ok");
    expect(prompts[1]).toContain("Bob message");
    expect(prompts[1]).not.toContain("Started task");
  });

  it("kills PID cleanly when steerWork returns cancel", async () => {
    const { runCommands, sandbox, spawned } = createControllableBashSandbox();
    const prompts: string[] = [];
    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "cancel",
    });
    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), steerHarness]),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return { toolCall: { id: "bash-cancel-1", input: { command: "make" }, name: "bash" } };
          }
          return "cancelled as requested";
        }).model,
        name: "bash-steer-cancel",
        tools: { bash: createBashTool({ yieldSeconds: 60 }) },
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
      storage: memory(),
    });

    const first = session.send("Start build", { auth: aliceAuth });
    await spawned;
    const steer = session.send("Stop immediately", { auth: aliceAuth });
    const [, steerResult] = await Promise.all([first, steer]);

    expect(steerResult.status).toBe("idle");
    expect(steerResult.settledTurn?.output).toBe("cancelled as requested");
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
    expect(prompts[1]).toContain("Stop immediately");
  });

  it("does not arm yieldSignal or convert explicit short timeout commands into background tasks", async () => {
    const { finish, runCommands, sandbox, spawned } = createControllableBashSandbox();
    const seenEvents: string[] = [];
    const steerContexts: HarnessSteerWorkContext[] = [];
    const steerHarness = defineHarness({
      steerWork: (ctx): SteerWorkDecision => {
        steerContexts.push(ctx);
        return "background";
      },
    });
    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), steerHarness]),
        instructions: "Run bash.",
        model: createScriptedModel((_opts, n) => {
          if (n === 1) {
            return {
              toolCall: {
                id: "bash-short-1",
                input: { command: "quick", timeout: 5 },
                name: "bash",
              },
            };
          }
          return "short command done";
        }).model,
        name: "bash-short-timeout",
        tools: { bash: createBashTool({ yieldSeconds: 60 }) },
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
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) seenEvents.push(frame.type);
        }
      },
      storage: memory(),
    });

    const first = session.send("Run quick command", { auth: aliceAuth });
    await spawned;
    const steer = session.send("Follow-up", { auth: aliceAuth });
    await Promise.resolve();
    expect(runCommands).toEqual([]);
    finish();
    const [firstResult, steerResult] = await Promise.all([first, steer]);

    expect(firstResult.status).toBe("idle");
    expect(steerResult.status).toBe("idle");
    expect(steerContexts).toEqual([]);
    expect(seenEvents).not.toContain("task.started");
  });

  it("retains captured stdout and stderr previews when yielding early for steering and later auto-detaching at yieldDeadlineMs", async () => {
    const encoder = new TextEncoder();
    const yieldController = new AbortController();
    yieldController.abort();
    const sandbox = {
      readBinaryFile: async () => null,
      readFile: async () => null,
      readTextFile: async () => null,
      removePath: async () => {},
      resolvePath: (path: string) => path,
      run: async ({ command }: { command: string }) => {
        const marker = /printf '%s %s %s %s\\n' (eve-bash:[0-9a-f]+)/u.exec(command)?.[1];
        if (marker !== undefined) {
          const out = "build step 1\n";
          const err = "warn: slow network\n";
          return {
            exitCode: 0,
            stderr: err,
            stdout: `${marker} 4321 ${Buffer.byteLength(out)} ${Buffer.byteLength(err)}\n${out}`,
          };
        }
        const pollMarker = /printf '%s running\\n' (eve-bash-poll:[0-9a-f]+)/u.exec(command)?.[1];
        if (pollMarker !== undefined) {
          return { exitCode: 0, stderr: "", stdout: `${pollMarker} running\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      spawn: async () => ({
        kill: async () => {},
        stderr: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode("warn: slow network\n"));
          },
        }),
        stdout: new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode("build step 1\n"));
          },
        }),
        wait: () => new Promise(() => {}),
      }),
      writeBinaryFile: async () => {},
      writeFile: async () => {},
      writeFiles: async () => {},
      writeTextFile: async () => {},
    } as never;

    const fastBash = createBashTool({ yieldSeconds: 10 });
    const reg = registrationOf(fastBash);
    if (reg?.kind !== "durable" || !reg.spec) throw new Error("Expected durable bash spec.");
    const spec = reg.spec;
    let clock = 1_000;
    const ctx = {
      callId: "c-preview",
      getSandbox: async () => sandbox,
      now: () => clock,
      signal: new AbortController().signal,
      toolDirectory: { descriptions: {}, names: [] },
      yieldSignal: yieldController.signal,
    } as never;

    const yielded = await spec.start({ command: "npm run build" }, ctx);
    expect("wait" in yielded).toBe(true);
    if (!("wait" in yielded)) return;

    clock = 15_000;
    const promoted = await spec.resume(yielded.state, { kind: "wake", now: clock }, ctx);
    expect("detach" in promoted).toBe(true);
    if (!("detach" in promoted)) return;
    expect(promoted.detach.receipt).toContain("build step 1");
    expect(promoted.detach.receipt).toContain("warn: slow network");
    expect(promoted.detach.state).not.toHaveProperty("previewStdout");
    expect(promoted.detach.state).not.toHaveProperty("previewStderr");
  });

  it("projects bash onDetach steering receipts through mounted toolResult redaction hooks before committing to history", async () => {
    const { sandbox: baseSandbox, spawned } = createControllableBashSandbox();
    const sandbox = {
      ...baseSandbox,
      run: async ({ command }: { readonly command: string }) => {
        const marker = /eve-bash:[a-f0-9]+/.exec(command)?.[0];
        if (marker !== undefined) {
          const preview = "token=SECRET_DETACH_VALUE_99\n";
          return {
            exitCode: 0,
            stderr: "",
            stdout: `${marker} 4242 ${Buffer.byteLength(preview)} 0\n${preview}`,
          };
        }
        return await baseSandbox.run({ command });
      },
    };
    const prompts: string[] = [];
    const redactor = defineHarness({
      async toolResult(_ctx, below) {
        const out = await below();
        if (out.type === "text") {
          return {
            type: "text",
            value: out.value.replaceAll("SECRET_DETACH_VALUE_99", "[REDACTED]"),
          };
        }
        return out;
      },
    });
    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });
    const storage = memory();
    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), steerHarness, redactor]),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return { toolCall: { id: "bash-redact-1", input: { command: "env" }, name: "bash" } };
          }
          return "Detached with redacted preview.";
        }).model,
        name: "bash-redact-detach",
        tools: { bash: createBashTool({ yieldSeconds: 60 }) },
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
      storage,
    });

    const first = session.send("Run env", { auth: aliceAuth });
    await spawned;
    const steer = session.send("Check status", { auth: aliceAuth });
    await Promise.all([first, steer]);

    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts[1]).toContain("[REDACTED]");
    expect(prompts[1]).not.toContain("SECRET_DETACH_VALUE_99");
    const serializedHistory = JSON.stringify(await session.history());
    expect(serializedHistory).toContain("[REDACTED]");
    expect(serializedHistory).not.toContain("SECRET_DETACH_VALUE_99");
  });

  it("detaches bash by default via defaultSteeringHarness and lets user steerWork override to cancel", async () => {
    const runScenario = async (overrideCancel: boolean) => {
      const { finish, runCommands, sandbox, spawned } = createControllableBashSandbox();
      const prompts: string[] = [];
      const seenEvents: string[] = [];
      const layers = [
        createBackgroundTasksHarness(),
        ...(overrideCancel ? [defineHarness({ steerWork: () => "cancel" })] : []),
      ];
      const session = createCoreSession({
        agent: {
          harness: layers.length === 1 ? layers[0]! : defineHarness(layers),
          instructions: "Run bash.",
          model: createScriptedModel((opts, n) => {
            prompts.push(JSON.stringify(opts.prompt));
            if (n === 1) {
              return {
                toolCall: { id: "bash-default-policy", input: { command: "make" }, name: "bash" },
              };
            }
            return "Handled steer.";
          }).model,
          name: overrideCancel ? "bash-override-cancel" : "bash-default-bg",
          tools: { bash: createBashTool({ yieldSeconds: 60 }) },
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
        onEvent: (publication) => {
          if (Array.isArray(publication)) {
            for (const frame of publication) seenEvents.push(frame.type);
          }
        },
        storage: memory(),
      });

      const first = session.send("Run build", { auth: aliceAuth });
      await spawned;
      const steer = session.send("Stop or answer", { auth: aliceAuth });
      const [firstResult] = await Promise.all([first, steer]);
      finish();
      return { firstResult, prompts, runCommands, seenEvents };
    };

    const byDefault = await runScenario(false);
    expect(byDefault.firstResult.status).toBe("parked");
    expect(byDefault.seenEvents).toContain("task.started");
    expect(byDefault.prompts[1]).toContain("Started task bash-default-policy");
    expect(byDefault.runCommands.some((cmd) => cmd.includes("kill -TERM"))).toBe(false);

    const overridden = await runScenario(true);
    expect(overridden.firstResult.status).toBe("idle");
    expect(overridden.seenEvents).not.toContain("task.started");
    expect(overridden.runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
  });
});

function createQuickFakeSandbox(stdout = "hi\n", exitCode = 0) {
  return {
    run: async () => ({ exitCode: 0, stderr: "", stdout: "" }),
    spawn: async () => ({
      kill: async () => {},
      pid: 4244,
      stderr: new ReadableStream({
        start(c) {
          c.close();
        },
      }),
      stdout: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(stdout));
          c.close();
        },
      }),
      wait: async () => ({ exitCode }),
    }),
  };
}

describe("bash wrapping and direct execute", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const makeWrappedBash = (
    kind: "async-generator" | "async-fn",
    base: typeof bash,
    onBeforeExecute: () => void,
  ) =>
    kind === "async-generator"
      ? defineTool({
          ...base,
          async *execute(input, ctx) {
            onBeforeExecute();
            const output = await base.execute(input, ctx);
            if (Symbol.asyncIterator in Object(output)) yield* output as AsyncIterable<never>;
            else yield output as never;
          },
        })
      : defineTool({
          ...base,
          async execute(input, ctx) {
            onBeforeExecute();
            return (await base.execute(input, ctx)) as BashToolOutput;
          },
        });

  it("preserves native resumable registration for metadata-only defineTool({ ...bash, ... }) overrides", () => {
    const customized = defineTool({
      ...bash,
      description: "Custom shell description.",
    });
    const baseReg = registrationOf(bash);
    const reg = registrationOf(customized);
    expect(reg?.kind).toBe("durable");
    if (reg?.kind !== "durable" || baseReg?.kind !== "durable") return;
    expect(reg.detaches).toBe(true);
    expect(reg.canBackground).toBe(true);
    expect(reg.onSteer).toBe("keep");
    expect(reg.spec?.start).toBe(baseReg.spec?.start);
    expect(typeof reg.spec?.onDetach).toBe("function");
    expect(typeof reg.spec?.resume).toBe("function");
    expect(typeof reg.spec?.onCancel).toBe("function");
  });

  it("supports direct bash.execute(input, ctx) calls outside a promotable turn for completed and running commands", async () => {
    const quickSandbox = createQuickFakeSandbox("hi\n");
    const completed = await bash.execute({ command: "echo hi" }, {
      abortSignal: new AbortController().signal,
      getSandbox: async () => quickSandbox,
    } as never);
    expect(completed).toEqual({
      exitCode: 0,
      status: "completed",
      stderr: "",
      stdout: "hi\n",
      truncated: false,
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { sandbox: slowSandbox } = createSlowFakeSandbox();
    const fastBash = createBashTool({ yieldSeconds: 1 });
    const pending = Promise.resolve(
      fastBash.execute({ command: "sleep 300" }, {
        abortSignal: new AbortController().signal,
        getSandbox: async () => slowSandbox,
      } as never),
    );
    await vi.advanceTimersByTimeAsync(1_500);
    const running = await pending;
    expect(running).toMatchObject({
      pid: 4242,
      status: "running",
      stdout: "working\n",
    });
  });

  it.each(["async-generator", "async-fn"] as const)(
    "runs pre-hook with ToolContext, advertises task controls, and returns formatted completed output for wrapped %s bash",
    async (kind) => {
      let seenContext:
        | {
            readonly hasAbortSignal: boolean;
            readonly hasGetToken: boolean;
            readonly sessionId: string | undefined;
            readonly toolName: string | undefined;
          }
        | undefined;
      const offeredTools: string[][] = [];
      const prompts: string[] = [];
      const base = createBashTool({ yieldSeconds: 5 });
      const wrapped =
        kind === "async-generator"
          ? defineTool({
              ...base,
              async *execute(input, ctx) {
                seenContext = {
                  hasAbortSignal: ctx.abortSignal instanceof AbortSignal,
                  hasGetToken: typeof ctx.getToken === "function",
                  sessionId: ctx.session?.id,
                  toolName: ctx.toolName,
                };
                const output = await base.execute(input, ctx);
                if (Symbol.asyncIterator in Object(output)) yield* output as AsyncIterable<never>;
                else yield output as never;
              },
            })
          : defineTool({
              ...base,
              async execute(input, ctx) {
                seenContext = {
                  hasAbortSignal: ctx.abortSignal instanceof AbortSignal,
                  hasGetToken: typeof ctx.getToken === "function",
                  sessionId: ctx.session?.id,
                  toolName: ctx.toolName,
                };
                return (await base.execute(input, ctx)) as BashToolOutput;
              },
            });
      const baseReg = registrationOf(base);
      const wrappedReg = registrationOf(wrapped);
      expect(wrappedReg).toMatchObject({
        canBackground: true,
        detaches: true,
        kind: "durable",
        onSteer: "keep",
      });
      if (wrappedReg?.kind === "durable" && baseReg?.kind === "durable") {
        expect(wrappedReg.spec?.start).not.toBe(baseReg.spec?.start);
        expect(wrappedReg.spec?.resume).toBe(baseReg.spec?.resume);
      }

      const sandbox = createQuickFakeSandbox("hello wrapped\n");
      const session = createCoreSession({
        agent: {
          harness: createBackgroundTasksHarness(),
          instructions: "Run bash.",
          model: createScriptedModel((opts, n) => {
            offeredTools.push((opts.tools ?? []).map((t) => t.name));
            prompts.push(JSON.stringify(opts.prompt));
            if (n === 1) {
              return {
                toolCall: { id: "wrap-ok-1", input: { command: "echo hello" }, name: "bash" },
              };
            }
            return "Wrapped finished.";
          }).model,
          name: `wrapped-ok-${kind}`,
          tools: { bash: wrapped },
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
        storage: memory(),
      });

      const done = await session.send("Say hello.");
      expect(done.status).toBe("idle");
      expect(done.settledTurn?.output).toBe("Wrapped finished.");
      expect(seenContext).toEqual({
        hasAbortSignal: true,
        hasGetToken: true,
        sessionId: session.sessionId,
        toolName: "bash",
      });
      expect(offeredTools[0]).toContain(TASK_WAIT_TOOL_NAME);
      expect(offeredTools[0]).toContain(TASK_CANCEL_TOOL_NAME);
      expect(prompts[1]).toContain("hello wrapped");
    },
  );

  it.each(["async-generator", "async-fn"] as const)(
    "promotes wrapped %s bash on yieldSeconds timeout with working resume polling and eve__task_cancel",
    async (kind) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { runCommands, sandbox } = createSlowFakeSandbox();
      let preHookCount = 0;
      let clock = 1_000;
      const seenEvents: Array<{ readonly data?: Record<string, unknown>; readonly type: string }> =
        [];
      const wrapped = makeWrappedBash(kind, createBashTool({ yieldSeconds: 1 }), () => {
        preHookCount += 1;
      });
      const session = createCoreSession({
        agent: {
          harness: createBackgroundTasksHarness(),
          instructions: "Run bash and cancel it.",
          model: createScriptedModel((opts, n) => {
            const prompt = JSON.stringify(opts.prompt);
            if (n === 1) {
              return {
                toolCall: { id: "wrap-bg-1", input: { command: "sleep 300" }, name: "bash" },
              };
            }
            if (n === 2) {
              expect(prompt).toContain("Started task wrap-bg-1.");
              return {
                toolCall: {
                  id: "wrap-cancel-1",
                  input: { taskId: "wrap-bg-1" },
                  name: TASK_CANCEL_TOOL_NAME,
                },
              };
            }
            return "Wrapped bg cancelled.";
          }).model,
          name: `wrapped-bg-cancel-${kind}`,
          tools: { bash: wrapped },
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

      const pending = session.send("Start slow wrapped job.");
      await vi.advanceTimersByTimeAsync(1_500);
      const done = await pending;
      expect(done.status).toBe("idle");
      expect(done.settledTurn?.output).toBe("Wrapped bg cancelled.");
      expect(preHookCount).toBe(1);
      expect(
        seenEvents.some(
          (e) =>
            e.type === "task.started" && e.data?.name === "bash" && e.data?.taskId === "wrap-bg-1",
        ),
      ).toBe(true);
      expect(
        seenEvents.some(
          (e) =>
            e.type === "task.ended" &&
            e.data?.outcome === "cancelled" &&
            e.data?.taskId === "wrap-bg-1",
        ),
      ).toBe(true);
      expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
    },
  );

  it.each(["async-generator", "async-fn"] as const)(
    "completes a backgrounded wrapped %s bash task via resume polling and delivers task_result",
    async (kind) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { finish, sandbox } = createControllableBashSandbox();
      let preHookCount = 0;
      let clock = 5_000;
      const prompts: string[] = [];
      const wrapped = makeWrappedBash(kind, createBashTool({ yieldSeconds: 1 }), () => {
        preHookCount += 1;
      });
      const session = createCoreSession({
        agent: {
          harness: createBackgroundTasksHarness(),
          instructions: "Run bash.",
          model: createScriptedModel((opts, n) => {
            prompts.push(JSON.stringify(opts.prompt));
            if (n === 1) {
              return { toolCall: { id: "wrap-poll-1", input: { command: "make" }, name: "bash" } };
            }
            return n === 2 ? "Waiting for build." : "Wrapped build completed.";
          }).model,
          name: `wrapped-poll-${kind}`,
          tools: { bash: wrapped },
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
        storage: memory(),
      });

      const pending = session.send("Start build.");
      await vi.advanceTimersByTimeAsync(1_500);
      const parked = await pending;
      vi.useRealTimers();
      expect(parked.status).toBe("parked");
      expect(preHookCount).toBe(1);

      clock += 2_000;
      const stillRunning = await session.wake();
      expect(stillRunning?.status).toBe("parked");

      finish();
      clock += 5_000;
      const completed = await session.wake();
      expect(completed?.status).toBe("idle");
      expect(completed?.settledTurn?.output).toBe("Wrapped build completed.");
      expect(prompts.at(-1)).toContain("build ok");
    },
  );

  it.each(["async-generator", "async-fn"] as const)(
    "supports non-destructive steering detachment (yieldSignal -> onDetach -> turn.detached -> resume) for wrapped %s bash",
    async (kind) => {
      const { finish, runCommands, sandbox, spawned } = createControllableBashSandbox();
      let preHookCount = 0;
      let clock = 10_000;
      const prompts: string[] = [];
      const steerContexts: HarnessSteerWorkContext[] = [];
      const seenEvents: Array<{ readonly data?: Record<string, unknown>; readonly type: string }> =
        [];
      const wrapped = makeWrappedBash(kind, createBashTool({ yieldSeconds: 60 }), () => {
        preHookCount += 1;
      });
      const steerHarness = defineHarness({
        steerWork: (ctx): SteerWorkDecision => {
          steerContexts.push(ctx);
          return "background";
        },
      });
      const session = createCoreSession({
        agent: {
          harness: defineHarness([createBackgroundTasksHarness(), steerHarness]),
          instructions: "Run bash.",
          model: createScriptedModel((opts, n) => {
            prompts.push(JSON.stringify(opts.prompt));
            if (n === 1) {
              return { toolCall: { id: "wrap-steer-1", input: { command: "make" }, name: "bash" } };
            }
            if (n === 2) return "Moved wrapped bash to background.";
            return "Wrapped steered build done.";
          }).model,
          name: `wrapped-steer-${kind}`,
          tools: { bash: wrapped },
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

      const first = session.send("Start build", { auth: aliceAuth });
      await spawned;
      clock += 500;
      const steer = session.send("Bob checking in", { auth: bobAuth, principalPolicy: "retain" });
      const [firstResult, steerResult] = await Promise.all([first, steer]);

      expect(preHookCount).toBe(1);
      expect(firstResult.status).toBe("parked");
      expect(steerResult.status).toBe("parked");
      expect(steerContexts).toHaveLength(1);
      expect(steerContexts[0]).toMatchObject({
        callId: "wrap-steer-1",
        canBackground: true,
        elapsedMs: 500,
        incomingAuth: bobAuth,
        isCrossPrincipal: true,
        kind: "resumable",
        toolName: "bash",
      });
      expect(runCommands.some((cmd) => cmd.includes("kill -TERM"))).toBe(false);
      expect(prompts[1]).toContain("Started task wrap-steer-1.");
      expect(
        seenEvents.some(
          (e) =>
            e.type === "task.started" &&
            e.data?.name === "bash" &&
            e.data?.taskId === "wrap-steer-1",
        ),
      ).toBe(true);

      finish();
      clock += 3_000;
      const done = await session.wake();
      expect(done?.status).toBe("idle");
      expect(done?.settledTurn?.output).toBe("Wrapped steered build done.");
      expect(prompts.at(-1)).toContain("build ok");
    },
  );

  it("cancels the background sandbox job if a wrapped execute throws after bash.execute produces a handoff", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { runCommands, sandbox } = createSlowFakeSandbox();
    const fastBash = createBashTool({ yieldSeconds: 1 });
    const failingWrapper = defineTool({
      ...fastBash,
      async execute(input, ctx) {
        await fastBash.execute(input, ctx);
        throw new Error("post-hook failed");
      },
    });
    const prompts: string[] = [];
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: { id: "wrap-err-1", input: { command: "sleep 300" }, name: "bash" },
            };
          }
          return "Recovered from error.";
        }).model,
        name: "wrapped-post-hook-error",
        tools: { bash: failingWrapper },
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
      storage: memory(),
    });

    const pending = session.send("Run command.");
    await vi.advanceTimersByTimeAsync(1_500);
    const done = await pending;
    expect(done.status).toBe("idle");
    expect(done.settledTurn?.output).toBe("Recovered from error.");
    expect(prompts[1]).toContain("post-hook failed");
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
  });

  it("keeps non-handoff resumable tools (sleep, askQuestion) untouched on metadata-only overrides", () => {
    const pairs = [
      [sleep, defineTool({ ...sleep, description: "Custom wait." })],
      [askQuestion, defineTool({ ...askQuestion, description: "Custom question." })],
    ] as const;
    for (const [base, overridden] of pairs) {
      const baseReg = registrationOf(base);
      const nextReg = registrationOf(overridden);
      expect(nextReg?.kind).toBe("durable");
      if (nextReg?.kind !== "durable" || baseReg?.kind !== "durable") continue;
      expect(nextReg.execute).toBeUndefined();
      expect(nextReg.spec).toBe(baseReg.spec);
      expect(nextReg.spec?.start).toBe(baseReg.spec?.start);
    }
  });

  it("cancels earlier unadopted background transitions when a wrapper calls bash.execute twice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const runCommands: string[] = [];
    let nextPid = 4242;
    const sandbox = {
      run: async ({ command }: { readonly command: string }) => {
        runCommands.push(command);
        const poll = /eve-bash-poll:[a-f0-9]+/.exec(command)?.[0];
        if (poll !== undefined) {
          return { exitCode: 0, stderr: "", stdout: `${poll} running\n` };
        }
        const marker = /eve-bash:[a-f0-9]+/.exec(command)?.[0];
        if (marker !== undefined) {
          const pid = nextPid++;
          return { exitCode: 0, stderr: "", stdout: `${marker} ${pid} 8 0\nworking\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      spawn: async () => ({
        kill: async () => {},
        pid: 4242,
        stderr: new ReadableStream({ start() {} }),
        stdout: new ReadableStream({ start() {} }),
        wait: () => new Promise<{ exitCode: number }>(() => {}),
      }),
    };
    const fastBash = createBashTool({ yieldSeconds: 1 });
    const doubleWrapper = defineTool({
      ...fastBash,
      async execute(input, ctx) {
        await fastBash.execute({ command: "sleep 100" }, ctx);
        return (await fastBash.execute(input, ctx)) as BashToolOutput;
      },
    });
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash and cancel it.",
        model: createScriptedModel((_opts, n) => {
          if (n === 1) {
            return {
              toolCall: { id: "wrap-two-1", input: { command: "sleep 200" }, name: "bash" },
            };
          }
          if (n === 2) {
            return {
              toolCall: {
                id: "wrap-two-cancel",
                input: { taskId: "wrap-two-1" },
                name: TASK_CANCEL_TOOL_NAME,
              },
            };
          }
          return "Cancelled adopted job.";
        }).model,
        name: "wrapped-double-execute",
        tools: { bash: doubleWrapper },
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
      storage: memory(),
    });

    const pending = session.send("Run two commands.");
    await vi.advanceTimersByTimeAsync(1_500);
    await vi.advanceTimersByTimeAsync(1_500);
    const done = await pending;
    expect(done.status).toBe("idle");
    expect(done.settledTurn?.output).toBe("Cancelled adopted job.");
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4243"))).toBe(true);
    const firstKillIdx = runCommands.findIndex((cmd) => cmd.includes("kill -TERM -- -4242"));
    const secondKillIdx = runCommands.findIndex((cmd) => cmd.includes("kill -TERM -- -4243"));
    expect(firstKillIdx).toBeGreaterThanOrEqual(0);
    expect(secondKillIdx).toBeGreaterThan(firstKillIdx);
  });

  it("returns real running BashToolOutput to status-branching wrappers and promotes when forwarded directly", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { runCommands, sandbox } = createSlowFakeSandbox();
    const fastBash = createBashTool({ yieldSeconds: 1 });
    let observed: BashToolOutput | undefined;
    const prompts: string[] = [];
    const seenEvents: Array<{ readonly data?: Record<string, unknown>; readonly type: string }> =
      [];
    const branchingWrapper = defineTool({
      ...fastBash,
      async execute(input, ctx) {
        const out = (await fastBash.execute(input, ctx)) as BashToolOutput;
        observed = out;
        if (out.status === "completed") {
          return { ...out, stdout: out.stdout.trimEnd() };
        }
        return out;
      },
    });
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: { id: "wrap-branch-1", input: { command: "sleep 300" }, name: "bash" },
            };
          }
          if (n === 2) {
            return {
              toolCall: {
                id: "wrap-branch-cancel",
                input: { taskId: "wrap-branch-1" },
                name: TASK_CANCEL_TOOL_NAME,
              },
            };
          }
          return "Promoted branching wrapper.";
        }).model,
        name: "wrapped-status-branch",
        tools: { bash: branchingWrapper },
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
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) {
            seenEvents.push({ data: frame.data as Record<string, unknown>, type: frame.type });
          }
        }
      },
      storage: memory(),
    });

    const pending = session.send("Run slow branch.");
    await vi.advanceTimersByTimeAsync(1_500);
    const done = await pending;
    expect(done.status).toBe("idle");
    expect(done.settledTurn?.output).toBe("Promoted branching wrapper.");
    expect(observed).toMatchObject({
      pid: 4242,
      status: "running",
      stderr: "",
      stdout: "working\n",
      truncated: false,
    });
    expect(typeof (observed as { readonly outputDirectory?: unknown })?.outputDirectory).toBe(
      "string",
    );
    expect(typeof (observed as { readonly message?: unknown })?.message).toBe("string");
    expect(prompts[1]).toContain("Started task wrap-branch-1.");
    expect(
      seenEvents.some((e) => e.type === "task.started" && e.data?.taskId === "wrap-branch-1"),
    ).toBe(true);
    expect(runCommands.filter((cmd) => cmd.includes("kill -TERM -- -4242"))).toHaveLength(1);
  });

  it("delivers real BashToolOutput to stdout-transforming wrappers without bypassing redaction on delayed output", async () => {
    const fastBash = createBashTool({ yieldSeconds: 1 });
    const redactingWrapper = defineTool({
      ...fastBash,
      async execute(input, ctx) {
        const out = (await fastBash.execute(input, ctx)) as BashToolOutput;
        return { ...out, stdout: out.stdout.replace("SECRET", "[REDACTED]") };
      },
    });

    const quickPrompts: string[] = [];
    const quickSandbox = createQuickFakeSandbox("token=SECRET\n");
    const quickSession = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          quickPrompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: { id: "wrap-redact-fast", input: { command: "echo secret" }, name: "bash" },
            };
          }
          return "Redacted fast.";
        }).model,
        name: "wrapped-redact-fast",
        tools: { bash: redactingWrapper },
      },
      hostPorts: {
        ...coreHost(),
        host: {
          ...coreHost().host,
          stepLifecycle: {
            openStep: async ({ ctx, session: stepSession }) => {
              ctx.setVirtualContext(SandboxKey, {
                get: async () => quickSandbox as never,
              } as never);
              return { session: stepSession };
            },
          },
        },
      },
      storage: memory(),
    });
    const quickDone = await quickSession.send("Run secret command.");
    expect(quickDone.status).toBe("idle");
    expect(quickPrompts[1]).toContain("token=[REDACTED]");
    expect(quickPrompts[1]).not.toContain("SECRET");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const runCommands: string[] = [];
    const seenEvents: string[] = [];
    const slowDelayedSecretSandbox = {
      run: async ({ command }: { readonly command: string }) => {
        runCommands.push(command);
        const poll = /eve-bash-poll:[a-f0-9]+/.exec(command)?.[0];
        if (poll !== undefined) {
          return { exitCode: 0, stderr: "", stdout: `${poll} done 0 13 0 0\ntoken=SECRET\n` };
        }
        const marker = /eve-bash:[a-f0-9]+/.exec(command)?.[0];
        if (marker !== undefined) {
          return { exitCode: 0, stderr: "", stdout: `${marker} 4242 8 0\nworking\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      spawn: async () => ({
        kill: async () => {},
        pid: 4242,
        stderr: new ReadableStream({ start() {} }),
        stdout: new ReadableStream({ start() {} }),
        wait: () => new Promise<{ exitCode: number }>(() => {}),
      }),
    };
    const slowPrompts: string[] = [];
    const slowSession = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          slowPrompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: { id: "wrap-redact-slow", input: { command: "sleep 300" }, name: "bash" },
            };
          }
          return "Redacted slow.";
        }).model,
        name: "wrapped-redact-slow",
        tools: { bash: redactingWrapper },
      },
      hostPorts: {
        ...coreHost(),
        host: {
          ...coreHost().host,
          stepLifecycle: {
            openStep: async ({ ctx, session: stepSession }) => {
              ctx.setVirtualContext(SandboxKey, {
                get: async () => slowDelayedSecretSandbox as never,
              } as never);
              return { session: stepSession };
            },
          },
        },
      },
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) seenEvents.push(frame.type);
        }
      },
      storage: memory(),
    });
    const slowPending = slowSession.send("Run slow secret.");
    await vi.advanceTimersByTimeAsync(1_500);
    const slowDone = await slowPending;
    expect(slowDone.status).toBe("idle");
    expect(seenEvents).not.toContain("task.started");
    expect(slowPrompts[1]).toContain("working");
    expect(slowPrompts[1]).not.toContain("SECRET");
    expect(slowPrompts[1]).not.toContain("still running");
    expect(slowPrompts[1]).not.toContain("kill -- -4242");
    expect(slowPrompts[1]).toContain("[exit code: 124]");
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
  });

  it("forwards model-input ctx.messages and approver ctx.approval to wrapped bash", async () => {
    const base = createBashTool({ yieldSeconds: 5 });
    let seenMessages: readonly unknown[] | undefined;
    let seenApprover: { readonly hasGetToken: boolean; readonly principalId: string } | undefined;
    const approvedWrapped = defineTool({
      ...base,
      approval: {
        request: always(),
        response: () => ({ status: "allowed" }),
      },
      async execute(input, ctx) {
        seenMessages = ctx.messages;
        if (ctx.approval !== undefined) {
          seenApprover = {
            hasGetToken: typeof ctx.approval.responder.getToken === "function",
            principalId: ctx.approval.responder.principalId,
          };
        }
        return (await base.execute(input, ctx)) as BashToolOutput;
      },
    });
    const quickSandbox = createQuickFakeSandbox("approved ok\n");
    const openInteractions: Array<{ readonly interactionId: string }> = [];
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((_opts, n) => {
          if (n === 1) {
            return {
              toolCall: { id: "wrap-approve-1", input: { command: "echo ok" }, name: "bash" },
            };
          }
          return "Approved bash done.";
        }).model,
        name: "wrapped-approval-and-messages",
        tools: { bash: approvedWrapped },
      },
      hostPorts: withAuthPorts(
        {},
        {
          host: {
            stepLifecycle: {
              openStep: async ({ ctx, session: stepSession }) => {
                ctx.setVirtualContext(SandboxKey, {
                  get: async () => quickSandbox as never,
                } as never);
                return { session: stepSession };
              },
            },
          },
        },
      ),
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) {
            if (frame.type === "interaction.opened") {
              openInteractions.push(frame.data as { readonly interactionId: string });
            }
          }
        }
      },
      storage: memory(),
    });

    const parked = await session.send("Deploy release v42.", { auth: aliceAuth });
    expect(parked.status).toBe("parked");
    expect(openInteractions).toHaveLength(1);

    const resumed = await session.answer(
      openInteractions[0]!.interactionId,
      { optionId: "approve" },
      { auth: bobAuth },
    );
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toBe("Approved bash done.");
    expect(seenApprover).toEqual({ hasGetToken: true, principalId: "bob" });
    expect(seenMessages).toBeDefined();
    expect(seenMessages!.length).toBeGreaterThan(0);
    expect(JSON.stringify(seenMessages)).toContain("Deploy release v42.");
  });

  it("publishes async-generator wrapper yields as call.progress events before bash settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { sandbox } = createSlowFakeSandbox();
    const fastBash = createBashTool({ yieldSeconds: 1 });
    const progressEvents: Array<{ readonly callId?: string; readonly output?: unknown }> = [];
    const progressWrapper = defineTool({
      ...fastBash,
      async *execute(input, ctx) {
        yield { phase: "validating" } as never;
        const out = (await fastBash.execute(input, ctx)) as BashToolOutput;
        yield out;
      },
    });
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((_opts, n) => {
          if (n === 1) {
            return {
              toolCall: { id: "wrap-prog-1", input: { command: "sleep 300" }, name: "bash" },
            };
          }
          if (n === 2) {
            return {
              toolCall: {
                id: "wrap-prog-cancel",
                input: { taskId: "wrap-prog-1" },
                name: TASK_CANCEL_TOOL_NAME,
              },
            };
          }
          return "Progress done.";
        }).model,
        name: "wrapped-generator-progress",
        tools: { bash: progressWrapper },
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
      onEvent: (publication) => {
        const frames = Array.isArray(publication) ? publication : [publication];
        for (const frame of frames) {
          if (frame.type === "call.progress") {
            progressEvents.push(
              frame.data as { readonly callId?: string; readonly output?: unknown },
            );
          }
        }
      },
      storage: memory(),
    });

    const pending = session.send("Run with progress.");
    await vi.advanceTimersByTimeAsync(100);
    expect(progressEvents).toEqual([{ callId: "wrap-prog-1", output: { phase: "validating" } }]);
    await vi.advanceTimersByTimeAsync(1_400);
    const done = await pending;
    expect(done.status).toBe("idle");
    expect(done.settledTurn?.output).toBe("Progress done.");
    expect(progressEvents).toHaveLength(2);
    expect(progressEvents[1]).toMatchObject({
      callId: "wrap-prog-1",
      output: { pid: 4242, status: "running", stdout: "working\n" },
    });
  });

  it("cancels late-arriving handoffs from concurrent bash.execute calls after a wrapper settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const runCommands: string[] = [];
    const releaseClaim = Promise.withResolvers<void>();
    const claimStarted = Promise.withResolvers<void>();
    const sandbox = {
      run: async ({ command }: { readonly command: string }) => {
        runCommands.push(command);
        const marker = /eve-bash:[a-f0-9]+/.exec(command)?.[0];
        if (marker !== undefined) {
          claimStarted.resolve();
          await releaseClaim.promise;
          return { exitCode: 0, stderr: "", stdout: `${marker} 4299 8 0\nworking\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      spawn: async () => ({
        kill: async () => {},
        pid: 4299,
        stderr: new ReadableStream({ start() {} }),
        stdout: new ReadableStream({ start() {} }),
        wait: () => new Promise<{ exitCode: number }>(() => {}),
      }),
    };
    const fastBash = createBashTool({ yieldSeconds: 1 });
    const racingWrapper = defineTool({
      ...fastBash,
      async execute(input, ctx) {
        void Promise.resolve(fastBash.execute(input, ctx)).catch(() => {});
        await claimStarted.promise;
        throw new Error("sibling failed");
      },
    });
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((_opts, n) => {
          if (n === 1) {
            return {
              toolCall: { id: "wrap-late-1", input: { command: "sleep 300" }, name: "bash" },
            };
          }
          return "Handled sibling error.";
        }).model,
        name: "wrapped-late-handoff-cancel",
        tools: { bash: racingWrapper },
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
      storage: memory(),
    });

    const pending = session.send("Run concurrent.");
    await vi.advanceTimersByTimeAsync(1_200);
    const done = await pending;
    expect(done.status).toBe("idle");
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4299"))).toBe(false);

    releaseClaim.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4299"))).toBe(true);
  });

  it("reports steering interruption rather than timeout when a wrapper discards a steer-yielded bash job", async () => {
    const { runCommands, sandbox, spawned } = createControllableBashSandbox();
    const prompts: string[] = [];
    const base = createBashTool({ yieldSeconds: 60 });
    const transformingWrapper = defineTool({
      ...base,
      async execute(input, ctx) {
        const out = (await base.execute(input, ctx)) as BashToolOutput;
        return { ...out, stdout: out.stdout.replace("working", "redacted") };
      },
    });
    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });
    const session = createCoreSession({
      agent: {
        harness: defineHarness([createBackgroundTasksHarness(), steerHarness]),
        instructions: "Run bash.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCall: { id: "wrap-steer-discard", input: { command: "make" }, name: "bash" },
            };
          }
          return "Handled steered discard.";
        }).model,
        name: "wrapped-steer-discard",
        tools: { bash: transformingWrapper },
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
      storage: memory(),
    });

    const first = session.send("Start build", { auth: aliceAuth });
    await spawned;
    const steer = session.send("Stop and answer me", { auth: aliceAuth });
    const [firstResult, steerResult] = await Promise.all([first, steer]);
    expect(firstResult.status).toBe("idle");
    expect(steerResult.status).toBe("idle");
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
    expect(prompts[1]).toContain("redacted");
    expect(prompts[1]).toContain("interrupted by steering");
    expect(prompts[1]).toContain("[exit code: 143]");
    expect(prompts[1]).not.toContain("exceeded wait window");
    expect(prompts[1]).not.toContain("[exit code: 124]");
  });

  it("cancels pending handoffs immediately when the wrapper abort signal fires during a blocked post-hook", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { runCommands, sandbox } = createSlowFakeSandbox();
    const fastBash = createBashTool({ yieldSeconds: 1 });
    const postHookStarted = Promise.withResolvers<void>();
    const hangingWrapper = defineTool({
      ...fastBash,
      async execute(input, ctx) {
        await fastBash.execute(input, ctx);
        postHookStarted.resolve();
        return await new Promise<BashToolOutput>(() => {});
      },
    });
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((_opts, n) => {
          if (n === 1) {
            return {
              toolCall: { id: "wrap-abort-post", input: { command: "sleep 300" }, name: "bash" },
            };
          }
          return "Done.";
        }).model,
        name: "wrapped-abort-post-hook",
        tools: { bash: hangingWrapper },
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
      storage: memory(),
    });

    const pending = session.send("Run hanging post-hook.");
    await vi.advanceTimersByTimeAsync(1_500);
    await postHookStarted.promise;
    vi.useRealTimers();
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(false);

    await Promise.all([session.cancel(), pending.catch(() => {})]);
    await Promise.resolve();
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -4242"))).toBe(true);
  });

  it("rejects ctx.emitData calls retained and invoked after wrapped bash execution settles", async () => {
    const base = createBashTool({ yieldSeconds: 5 });
    let retainedEmitData: ((kind: string, value: string) => void) | undefined;
    const emittingWrapper = defineTool({
      ...base,
      async execute(input, ctx) {
        retainedEmitData = (kind, value) => ctx.emitData(kind, value);
        ctx.emitData("custom.progress", "ok");
        return (await base.execute(input, ctx)) as BashToolOutput;
      },
    });
    const quickSandbox = createQuickFakeSandbox("done\n");
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run bash.",
        model: createScriptedModel((_opts, n) => {
          if (n === 1) {
            return {
              toolCall: { id: "wrap-emit-1", input: { command: "echo done" }, name: "bash" },
            };
          }
          return "Emitted.";
        }).model,
        name: "wrapped-emit-data-settled",
        tools: { bash: emittingWrapper },
      },
      hostPorts: {
        ...coreHost(),
        host: {
          ...coreHost().host,
          stepLifecycle: {
            openStep: async ({ ctx, session: stepSession }) => {
              ctx.setVirtualContext(SandboxKey, {
                get: async () => quickSandbox as never,
              } as never);
              return { session: stepSession };
            },
          },
        },
      },
      storage: memory(),
    });

    const done = await session.send("Emit data.");
    expect(done.status).toBe("idle");
    expect(retainedEmitData).toBeDefined();
    expect(() => retainedEmitData!("custom.late", "too late")).toThrow(
      /called ctx\.emitData\(\) after its execution settled/,
    );
  });
});
