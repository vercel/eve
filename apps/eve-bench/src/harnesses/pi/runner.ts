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
  type CliOptions,
} from "./plan.ts";
import { PiTranscript, SecretRedactor } from "./output.ts";
import {
  AGENT_BUDGET_ENV,
  agentDeadline,
  agentTimeoutFailure,
  killProcessTree,
  msUntilDeadline,
  supervisedExitCode,
} from "../runtime.ts";

const OUTPUT_LIMIT = 64 * 1024 * 1024;
const INSTRUCTION_LIMIT = 1024 * 1024;
const TRUNCATED = "\n[eve-bench] CLI output truncated at 64 MiB\n";

async function main(): Promise<number> {
  const deadline = agentDeadline(process.env[AGENT_BUDGET_ENV]);
  const ctx = JSON.parse(process.env.EVE_BENCH_CLI_CONTEXT!) as HarnessRunContext;
  const options = JSON.parse(process.env.EVE_BENCH_CLI_OPTIONS!) as CliOptions;
  if (process.env.EVE_BENCH_CLI_NAME !== "pi") throw new Error("Unsupported CLI harness");
  validateOptions(options);
  const start = Date.now();
  let agentStart: number | undefined;
  let exitCode = 1;
  let failure: string | undefined;
  let signal: string | null = null;
  let answered = false;
  let runtimeDir: string | undefined;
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
    const plan = executionPlan(options, ctx, runtimeDir, instruction);
    for (const config of plan.configs) {
      await mkdir(dirname(config.path), { recursive: true });
      await writeFile(config.path, config.content, { mode: 0o600 });
    }
    const { entry } = JSON.parse(
      await readFile(join(ctx.installDir, "arch/entry.json"), "utf8"),
    ) as { entry: string };
    const executable = join(ctx.installDir, "arch", entry);
    const baseEnv = cliEnv(process.env, plan.env);
    const version = await run(executable, ["--version"], baseEnv, ctx, "cli-setup.log", secret);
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
      "pi.jsonl",
      secret,
      { input: plan.stdin, deadline },
    );
    const transcript = result.transcript!;
    exitCode = supervisedExitCode(result.timedOut, result.code);
    signal = result.signal;
    const timeout = result.timedOut ? agentTimeoutFailure() : undefined;
    if (transcript.usage || transcript.reachedModel || timeout) {
      const recorded: Record<string, unknown> = {};
      if (transcript.usage) recorded.usage = transcript.usage;
      if (transcript.reachedModel) recorded.reachedModel = true;
      recorded.overhead = transcript.overhead;
      if (timeout) {
        recorded.status = "failed";
        recorded.failure = timeout;
      }
      await writeFile(join(ctx.logsDir, "result.json"), `${JSON.stringify(recorded, null, 2)}\n`);
    }
    answered = await writeFile(join(ctx.taskWorkdir, "answer.json"), transcript.text ?? "", {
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
    if (timeout) failure = `pi: ${timeout.message}.`;
    if (result.errorEvent && exitCode === 0) {
      exitCode = 1;
      failure = "pi emitted an error event despite exiting zero.";
    }
  } catch (error) {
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
      name: "pi",
      version: options.version,
      model: ctx.model,
      baseUrl: options.baseUrl ?? GATEWAY_BASE_URL,
      reasoning: options.reasoning ?? null,
      protocol: cliProtocol(ctx.model),
      installLocation: "host",
      containerInstallMs: 0,
      setupMs: (agentStart ?? end) - start,
      agentMs: agentStart === undefined ? 0 : end - agentStart,
      exitCode,
      signal,
    };
    if (failure) runtimeResult.failure = failure;
    await writeFile(
      join(ctx.logsDir, "cli-runtime.json"),
      `${JSON.stringify(runtimeResult, null, 2)}\n`,
    ).catch(() => {});
  }
  if (failure) process.stderr.write(`[eve-bench] ${failure}\n`);
  return exitCode;
}

function lineReader(onLine: (line: string) => void, limit = Infinity) {
  let line = "";
  let skip = false;
  return {
    push(chunk: string) {
      for (const piece of chunk.split(/(?<=\n)/)) {
        if (!skip) line += piece;
        if (line.length > limit) {
          line = "";
          skip = true;
        }
        if (piece.endsWith("\n")) {
          if (!skip) onLine(line);
          line = "";
          skip = false;
        }
      }
    },
    flush() {
      if (line && !skip) onLine(line);
    },
  };
}

async function run(
  entry: string,
  args: string[],
  env: Record<string, string>,
  ctx: HarnessRunContext,
  logName: string,
  secret: string,
  agent?: { readonly input: string; readonly deadline: number | undefined },
) {
  const log = createWriteStream(join(ctx.logsDir, logName), { mode: 0o600 });
  let bytes = 0;
  let text = "";
  let truncated = false;
  let errorEvent = false;
  const transcript = agent ? new PiTranscript() : undefined;
  const errors = lineReader((line) => {
    try {
      if (isErrorEvent(JSON.parse(line))) errorEvent = true;
    } catch {}
  }, INSTRUCTION_LIMIT);
  const transcriptLines = lineReader((line) => transcript?.push(line));
  const transcriptDecoder = new StringDecoder("utf8");
  const emit = (chunk: string, stdout: boolean) => {
    if (stdout && agent) errors.push(chunk);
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
      log.write(TRUNCATED);
      process.stdout.write(TRUNCATED);
    }
  };
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: ctx.taskWorkdir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let timedOut = false;
  const remainingMs = msUntilDeadline(agent?.deadline);
  const timer =
    remainingMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          if (child.pid !== undefined) killProcessTree(child.pid);
        }, remainingMs);
  child.stdin.on("error", () => {});
  child.stdin.end(agent?.input);
  const forwardTerm = () => child.kill("SIGTERM");
  const forwardInt = () => child.kill("SIGINT");
  process.on("SIGTERM", forwardTerm);
  process.on("SIGINT", forwardInt);
  const stdout = new SecretRedactor(secret);
  const stderr = new SecretRedactor(secret);
  child.stdout.on("data", (chunk: Buffer) => {
    if (agent) transcriptLines.push(transcriptDecoder.write(chunk));
    emit(stdout.push(chunk), true);
  });
  child.stderr.on("data", (chunk: Buffer) => emit(stderr.push(chunk), false));
  let spawnFailed = false;
  child.on("error", () => {
    spawnFailed = true;
  });
  const { code, signal } = await new Promise<{ code: number; signal: string | null }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code: spawnFailed ? 1 : (code ?? 1), signal }));
  });
  clearTimeout(timer);
  process.off("SIGTERM", forwardTerm);
  process.off("SIGINT", forwardInt);
  if (agent) transcriptLines.push(transcriptDecoder.end());
  emit(stdout.finish(), true);
  emit(stderr.finish(), false);
  if (agent) errors.flush();
  log.end();
  await finished(log);
  return { code, signal, text, errorEvent, timedOut, transcript };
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
