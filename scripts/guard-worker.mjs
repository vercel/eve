import { parentPort, workerData } from "node:worker_threads";
import { API } from "typescript/sync";
import { checkComments } from "./comment-policy.mjs";
import { checkPublicExports } from "./public-exports.mjs";

using api = new API();
const issues =
  workerData.task === "public-exports"
    ? await checkPublicExports({ api, skipVendorCompiled: true })
    : await checkComments({ api, skipSyncExtensions: true });

parentPort?.postMessage(issues);
