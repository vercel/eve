import { installCodeTooling } from "eve/extensions/code/sandbox";
import { defineSandbox } from "eve/sandbox";
import { HostSandbox } from "eve/sandbox/host";
import { VercelSandbox } from "eve/sandbox/vercel";

const unsetHarnessEnv = Object.fromEntries(
  Object.keys(process.env)
    .filter(
      (key) =>
        key.startsWith("EVE_BENCH_") ||
        key.startsWith("EVE_AGENT_") ||
        key === "EVE_PROJECT_DIR" ||
        key === "EVE_INSTRUCTION_PATH" ||
        key === "EVE_HOST" ||
        key === "EVE_PORT" ||
        key === "EVE_STARTUP_TIMEOUT_MS",
    )
    .map((key) => [key, undefined]),
);

const isBenchmark = Boolean(process.env.EVE_BENCH_MODEL || process.env.EVE_BENCH_TASK_WORKDIR);

const hostEnvironment = HostSandbox.environment({ env: unsetHarnessEnv });

export const environment = isBenchmark
  ? hostEnvironment
  : VercelSandbox.environment({
      prepare: (sandbox) => installCodeTooling(sandbox),
    });

export default defineSandbox(() => {
  const cwd = process.env.EVE_BENCH_TASK_WORKDIR;
  if (cwd) {
    return hostEnvironment.open({ cwd });
  }
  if (isBenchmark) {
    throw new Error("EVE_BENCH_TASK_WORKDIR must be set when running in benchmark mode.");
  }
  return (environment as ReturnType<typeof VercelSandbox.environment>).open();
});
