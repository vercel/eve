import { pathToFileURL } from "node:url";
import { workerData } from "node:worker_threads";

if (workerData?.eveOutput === "stderr") {
  process.stdout.write = process.stderr.write.bind(process.stderr);
}

if (!import.meta.url.endsWith(".ts")) {
  await import("../../package-imports-hook.js");
}

await import(
  typeof workerData?.eveNodeWorkerEntry === "string"
    ? pathToFileURL(workerData.eveNodeWorkerEntry).href
    : "#compiled/env-runner/node-worker.js"
);
