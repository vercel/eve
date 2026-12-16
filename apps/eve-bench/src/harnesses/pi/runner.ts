import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";

import type { HarnessRunContext } from "../../core/harness.ts";
import {
  GATEWAY_BASE_URL,
  cliEnv,
  cliProtocol,
  executionPlan,
  validateOptions,
  type CliName,
  type CliOptions,
} from "./plan.ts";
import {
  addStep,
  assistantStep,
  assistantUsage,
  finalAssistantText,
  modelResponded,
  SecretRedactor,
  type CliOverhead,
  type CliUsage,
} from "./output.ts";
import {
  AGENT_BUDGET_ENV,
  agentDeadline,
  agentTimeoutFailure,
  killProcessTree,
  msUntilDeadline,
  supervisedExitCode,
} from "../agent-deadline.ts";

const OUTPUT_LIMIT = 64 * 1024 * 1024;
const INSTRUCTION_LIMIT = 1024 * 1024;

async function main(): Promise<number> {
  // The budget covers the whole agent step, setup included, counted on this process's clock.
  const deadline = agentDeadline(process.env[AGENT_BUDGET_ENV]);
  const ctx = JSON.parse(process.env.EVE_BENCH_CLI_CONTEXT!) as HarnessRunContext;
  const options = JSON.parse(process.env.EVE_BENCH_CLI_OPTIONS!) as CliOptions;
  const name = validateOptions(process.env.EVE_BENCH_CLI_NAME as CliName, options);
  const start = Date.now();
  let agentStart: number | undefined;
  let exitCode = 1;
  let failure: string | undefined;
  let signal: string | null = null;
  let answered = false;
  let runtimeDir: string | undefined;
  // Only what the runner itself created under the real HOME, never pre-existing image files.
  const secret = process.env.AI_GATEWAY_API_KEY;
  try {
    await mkdir(ctx.logsDir, { recursive: true }).catch(() => {
      throw new Error(`CLI logs directory ${ctx.logsDir} could not be created.`);
    });
    runtimeDir = await mkdtemp(join(ctx.installDir, ".cli-runtime-")).catch(() => {
      throw new Error(`CLI runtime directory could not be created in ${ctx.installDir}.`);
    });
    if (!secret?.trim())
      throw new Error("AI_GATEWAY_API_KEY must be forwarded to the CLI runtime environment.");
    if (secret.length > 8192 || /[\r\n\0]/.test(secret))
      throw new Error("AI_GATEWAY_API_KEY has an invalid format.");
    if ((await stat(ctx.instructionPath)).size > INSTRUCTION_LIMIT)
      throw new Error("CLI instruction exceeds 1 MiB.");
    const instruction = await readFile(ctx.instructionPath, "utf8");
    const plan = executionPlan(name, options, ctx, runtimeDir, instruction);
    for (const config of plan.configs) {
      await mkdir(dirname(config.path), { recursive: true });
      await writeFile(config.path, config.content, { mode: 0o600 });
    }
    const { entry, native = false } = JSON.parse(
      await readFile(join(ctx.installDir, "arch/entry.json"), "utf8"),
    ) as { entry: string; native?: boolean };
    // Launched by absolute path under the bundled Node (process.execPath), so PATH stays the image's.
    const executable = join(ctx.installDir, "arch", entry);
    const baseEnv = cliEnv(process.env, plan.env);
    const version = await run(
      executable,
      ["--version"],
      baseEnv,
      ctx,
      "cli-setup.log",
      secret,
      false,
      undefined,
      native,
    );
    const escapedVersion = options.version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      version.code !== 0 ||
      !new RegExp(`(?:^|\\s)${escapedVersion}(?:\\s|$)`).test(version.text)
    ) {
      throw new Error(
        "Pinned CLI failed its --version check; native package/runtime compatibility must be checked before benchmarking.",
      );
    }
    agentStart = Date.now();
    const result = await run(
      executable,
      plan.args,
      { ...baseEnv, AI_GATEWAY_API_KEY: secret, OPENAI_API_KEY: secret },
      ctx,
      `${name}.jsonl`,
      secret,
      name !== "codex",
      plan.stdin,
      native,
      name === "pi",
      deadline,
    );
    exitCode = supervisedExitCode(result.timedOut, result.code);
    signal = result.signal;
    const timeout = result.timedOut ? agentTimeoutFailure() : undefined;
    // The trial reads usage from the agent's result.json, like every other harness.
    if (result.usage || result.reachedModel || timeout) {
      const recorded: Record<string, unknown> = {};
      if (result.usage) recorded.usage = result.usage;
      if (result.reachedModel) recorded.reachedModel = true;
      if (result.overhead) recorded.overhead = result.overhead;
      if (timeout) {
        recorded.status = "failed";
        recorded.failure = timeout;
      }
      await writeFile(join(ctx.logsDir, "result.json"), `${JSON.stringify(recorded, null, 2)}\n`);
    }
    // After result.json, so usage and a timeout survive an agent that removed or replaced its workdir.
    // Answer-graded tasks score an empty answer 0 rather than failing to read a missing file.
    answered = await writeFile(join(ctx.taskWorkdir, "answer.json"), result.assistantText ?? "", {
      mode: 0o600,
    }).then(
      () => true,
      () => {
        process.stderr.write(
          `[eve-bench] could not write ${join(ctx.taskWorkdir, "answer.json")}.\n`,
        );
        return false;
      },
    );
    if (timeout) failure = `${name}: ${timeout.message}.`;
    if (result.errorEvent && exitCode === 0) {
      exitCode = 1;
      failure = `${name} emitted an error event despite exiting zero.`;
    }
  } catch (error) {
    // Only our actionable messages are emitted; filesystem/spawn diagnostics can contain arbitrary data.
    const message = error instanceof Error ? error.message : "";
    failure =
      /^(AI_GATEWAY_API_KEY |CLI instruction |CLI logs directory |CLI runtime directory |Pinned CLI |CLI model |Unsupported .* reasoning)/.test(
        message,
      )
        ? message
        : "CLI setup or execution failed; inspect the redacted CLI logs and the pinned bundle.";
  } finally {
    const end = Date.now();
    if (runtimeDir) await rm(runtimeDir, { recursive: true, force: true });
    if (!answered)
      await writeFile(join(ctx.taskWorkdir, "answer.json"), "", { mode: 0o600 }).catch(() => {});
    const runtimeResult: Record<string, unknown> = {
      name,
      version: options.version,
      model: ctx.model,
      baseUrl: options.baseUrl ?? GATEWAY_BASE_URL,
      reasoning: options.reasoning ?? null,
      protocol: cliProtocol(name, ctx.model),
      installLocation: "host",
      containerInstallMs: 0,
      setupMs: (agentStart ?? end) - start,
      agentMs: agentStart === undefined ? 0 : end - agentStart,
      exitCode,
      signal,
    };
    if (failure) runtimeResult.failure = failure;
    // Without a logs directory the failure still reaches stderr below.
    await writeFile(
      join(ctx.logsDir, "cli-runtime.json"),
      `${JSON.stringify(runtimeResult, null, 2)}\n`,
    ).catch(() => {});
  }
  if (failure) process.stderr.write(`[eve-bench] ${failure}\n`);
  return exitCode;
}

async function run(
  entry: string,
  args: string[],
  env: Record<string, string>,
  ctx: HarnessRunContext,
  logName: string,
  secret: string,
  detectErrors = false,
  input?: string,
  native = false,
  captureAssistantText = false,
  deadline?: number,
): Promise<{
  code: number;
  signal: string | null;
  text: string;
  errorEvent: boolean;
  timedOut: boolean;
  reachedModel: boolean;
  assistantText?: string;
  usage?: CliUsage;
  overhead?: CliOverhead;
}> {
  const log = createWriteStream(join(ctx.logsDir, logName), { mode: 0o600 });
  let bytes = 0;
  let text = "";
  let line = "";
  let skipLine = false;
  let errorEvent = false;
  let assistantText: string | undefined;
  let usage: CliUsage | undefined;
  let overhead: CliOverhead = { modelSteps: 0, toolCalls: {} };
  let reachedModel = false;
  let assistantLine = "";
  const assistantDecoder = new StringDecoder("utf8");
  let truncated = false;
  const emit = (chunk: string, stdout: boolean) => {
    if (stdout && detectErrors) {
      for (const piece of chunk.split(/(?<=\n)/)) {
        if (!skipLine) line += piece;
        if (line.length > INSTRUCTION_LIMIT) {
          line = "";
          skipLine = true;
        }
        if (piece.endsWith("\n")) {
          if (!skipLine) {
            try {
              if (isErrorEvent(JSON.parse(line))) errorEvent = true;
            } catch {
              /* Native diagnostics need not be JSON. */
            }
          }
          line = "";
          skipLine = false;
        }
      }
    }
    if (text.length < 65536) text += chunk.slice(0, 65536 - text.length);
    const buffer = Buffer.from(chunk);
    const kept = buffer.subarray(0, Math.max(0, OUTPUT_LIMIT - bytes));
    bytes += kept.length;
    if (kept.length > 0) {
      log.write(kept);
      process.stdout.write(kept);
    }
    if (!truncated && kept.length < buffer.length) {
      truncated = true;
      log.write("\n[eve-bench] CLI output truncated at 64 MiB\n");
      process.stdout.write("\n[eve-bench] CLI output truncated at 64 MiB\n");
    }
  };
  const captureAssistant = (chunk: Buffer, final = false) => {
    if (!captureAssistantText) return;
    assistantLine += final ? assistantDecoder.end() : assistantDecoder.write(chunk);
    for (const piece of assistantLine.split(/(?<=\n)/)) {
      if (!piece.endsWith("\n")) {
        assistantLine = piece;
        return;
      }
      assistantLine = "";
      assistantText = finalAssistantText(piece) ?? assistantText;
      reachedModel ||= modelResponded(piece);
      const step = assistantStep(piece);
      if (step) overhead = addStep(overhead, step);
      const turn = assistantUsage(piece);
      if (turn) {
        usage ??= { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
        usage.inputTokens += turn.inputTokens;
        usage.outputTokens += turn.outputTokens;
        usage.cachedTokens += turn.cachedTokens;
      }
    }
  };
  const child = spawn(native ? entry : process.execPath, native ? args : [entry, ...args], {
    cwd: ctx.taskWorkdir,
    env,
    // No process group of its own: the trial's hard kill of the agent step's group must reach the CLI.
    stdio: ["pipe", "pipe", "pipe"],
  });
  let timedOut = false;
  const remainingMs = msUntilDeadline(deadline);
  const timer =
    remainingMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          if (child.pid !== undefined) killProcessTree(child.pid);
        }, remainingMs);
  // A CLI may exit before consuming stdin; its exit status remains authoritative.
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  const forwardTerm = () => child.kill("SIGTERM");
  const forwardInt = () => child.kill("SIGINT");
  process.on("SIGTERM", forwardTerm);
  process.on("SIGINT", forwardInt);
  const stdout = new SecretRedactor(secret);
  const stderr = new SecretRedactor(secret);
  child.stdout.on("data", (chunk: Buffer) => {
    captureAssistant(chunk);
    emit(stdout.push(chunk), true);
  });
  child.stderr.on("data", (chunk: Buffer) => emit(stderr.push(chunk), false));
  let spawnFailed = false;
  child.on("error", () => {
    spawnFailed = true;
  });
  const result = await new Promise<{ code: number; signal: string | null }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code: spawnFailed ? 1 : (code ?? 1), signal }));
  });
  clearTimeout(timer);
  process.off("SIGTERM", forwardTerm);
  process.off("SIGINT", forwardInt);
  captureAssistant(Buffer.alloc(0), true);
  emit(stdout.finish(), true);
  emit(stderr.finish(), false);
  if (detectErrors && line && !skipLine) {
    try {
      if (isErrorEvent(JSON.parse(line))) errorEvent = true;
    } catch {
      /* Partial diagnostic. */
    }
  }
  log.end();
  await finished(log);
  const summary: {
    code: number;
    signal: string | null;
    text: string;
    errorEvent: boolean;
    timedOut: boolean;
    reachedModel: boolean;
    assistantText?: string;
    usage?: CliUsage;
    overhead?: CliOverhead;
  } = {
    ...result,
    text,
    errorEvent,
    timedOut,
    reachedModel,
  };
  if (assistantText !== undefined) summary.assistantText = assistantText;
  if (usage) summary.usage = usage;
  // Only a run whose output was parsed knows its steps; zero parsed steps is then a real zero.
  if (captureAssistantText) summary.overhead = overhead;
  return summary;
}

function isErrorEvent(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const event = value as { type?: string; errorMessage?: unknown; message?: unknown };
  if (event.type === "error" || typeof event.errorMessage === "string") return true;
  return event.message !== undefined && isErrorEvent(event.message);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.stderr.write("[eve-bench] Invalid CLI runtime context or unwritable logs directory.\n");
    process.exitCode = 1;
  },
);
