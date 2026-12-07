import { parentPort, workerData } from "node:worker_threads";
import { checkComments } from "./comment-policy.mjs";
import { createSourceFileCache } from "./guard-ast.mjs";
import { checkPublicExports } from "./public-exports.mjs";

const issues =
  workerData.task === "public-exports"
    ? await checkPublicExports({ skipVendorCompiled: true })
    : await checkComments({ sourceFileCache: createSourceFileCache(), skipSyncExtensions: true });

parentPort?.postMessage(issues);
