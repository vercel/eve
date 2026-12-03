#!/usr/bin/env node
import { fileURLToPath } from "node:url";

import { createCli } from "capable-kit/cli";

import { app } from "../app.ts";

export const cli = createCli(app, { invocationName: "eve-bench" });

type SurfaceArgs = {
  readonly argv: readonly string[];
  readonly wait: boolean;
  readonly format: string;
};

export function splitSurfaceArgs(argv: readonly string[]): SurfaceArgs {
  const forwarded: string[] = [];
  let wait = false;
  let format = "console";
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) break;
    if (argument === "--wait") {
      wait = true;
    } else if (argument === "--json") {
      json = true;
    } else if (argument === "--format") {
      format = argv[index + 1] ?? "";
      index += 1;
    } else if (argument.startsWith("--format=")) {
      format = argument.slice("--format=".length);
    } else {
      forwarded.push(argument);
    }
  }

  return { argv: forwarded, wait, format: json ? "json" : format };
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const surface = splitSurfaceArgs(argv);
  if (!surface.wait) return cli.run(argv);
  if (surface.argv[0] !== "jobs" || surface.argv[1] !== "start") {
    process.stderr.write("Option --wait is only available for `jobs start`.\n");
    return 2;
  }

  if (surface.format !== "console" && surface.format !== "json" && surface.format !== "junit") {
    process.stderr.write(`Unknown report format: ${surface.format}\n`);
    return 2;
  }
  const startArgs = surface.argv;
  let output = "";
  const exitCode = await cli.run([...startArgs, "--json"], {
    io: { stdout: (text) => (output += text) },
  });
  if (exitCode !== 0) return exitCode;
  const started = JSON.parse(output) as { readonly job: string };
  return waitForJob(started.job, surface.format);
}

/** Waits for a started job, prints its report, and cancels it on SIGINT/SIGTERM (exit 130). */
export async function waitForJob(
  job: string,
  format: "console" | "json" | "junit",
): Promise<number> {
  const cancel = () => void app.jobs.cancel({ job });
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    for (;;) {
      const status = await app.jobs.status({ job });
      if (status.state === "completed") {
        process.stdout.write(await app.jobs.report({ job, format }));
        return 0;
      }
      if (status.state === "failed") {
        process.stderr.write(`${status.error ?? `Job ${job} failed`}\n`);
        return 1;
      }
      if (status.state === "cancelled") return 130;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === fileURLToPath(new URL(`file://${process.argv[1]}`))
) {
  process.exitCode = await runCli(process.argv.slice(2));
}
