import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { findPackageJson } from "../_shared.mjs";

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));
const worldVercelRoot = realpathSync(
  (await findPackageJson("@workflow/world-vercel", packageRoot)).packageRoot,
);
const worldLocalRoot = realpathSync(
  (await findPackageJson("@workflow/world-local", packageRoot)).packageRoot,
);
const worldVercelRequire = createRequire(join(worldVercelRoot, "package.json"));
const workflowUndiciRoot = realpathSync(dirname(worldVercelRequire.resolve("undici/package.json")));

const SLIM_WORKFLOW_UNDICI_ID = "\0eve-slim-workflow-undici";

function isInsideRoot(filePath, root) {
  let resolved;
  try {
    resolved = realpathSync(filePath);
  } catch {
    return false;
  }
  const offset = relative(root, resolved);
  return offset !== "" && !offset.startsWith("..") && !isAbsolute(offset);
}

function toImportPath(filePath) {
  return JSON.stringify(filePath.replaceAll("\\", "/"));
}

const requiredUndiciPaths = [
  "lib/dispatcher/dispatcher.js",
  "lib/api/index.js",
  "lib/dispatcher/agent.js",
  "lib/dispatcher/retry-agent.js",
  "lib/handler/decorator-handler.js",
  "lib/core/errors.js",
  "lib/core/util.js",
  "lib/global.js",
].map((subpath) => join(workflowUndiciRoot, subpath));

const hasRequiredUndiciPaths = requiredUndiciPaths.every((filePath) => existsSync(filePath));

const slimWorkflowUndiciSource = [
  `import Dispatcher from ${toImportPath(join(workflowUndiciRoot, "lib/dispatcher/dispatcher.js"))};`,
  `import api from ${toImportPath(join(workflowUndiciRoot, "lib/api/index.js"))};`,
  `import Agent from ${toImportPath(join(workflowUndiciRoot, "lib/dispatcher/agent.js"))};`,
  `import RetryAgent from ${toImportPath(join(workflowUndiciRoot, "lib/dispatcher/retry-agent.js"))};`,
  `import DecoratorHandler from ${toImportPath(join(workflowUndiciRoot, "lib/handler/decorator-handler.js"))};`,
  `import errors from ${toImportPath(join(workflowUndiciRoot, "lib/core/errors.js"))};`,
  `import util from ${toImportPath(join(workflowUndiciRoot, "lib/core/util.js"))};`,
  `import globalDispatcher from ${toImportPath(join(workflowUndiciRoot, "lib/global.js"))};`,
  `Object.assign(Dispatcher.prototype, api);`,
  `const { InvalidArgumentError } = errors;`,
  `const { getGlobalDispatcher } = globalDispatcher;`,
  `function request(url, opts, handler) {`,
  `  if (typeof opts === "function") {`,
  `    handler = opts;`,
  `    opts = null;`,
  `  }`,
  `  if (!url || (typeof url !== "string" && typeof url !== "object" && !(url instanceof URL))) {`,
  `    throw new InvalidArgumentError("invalid url");`,
  `  }`,
  `  if (opts != null && typeof opts !== "object") {`,
  `    throw new InvalidArgumentError("invalid opts");`,
  `  }`,
  `  if (opts && opts.path != null) {`,
  `    if (typeof opts.path !== "string") {`,
  `      throw new InvalidArgumentError("invalid opts.path");`,
  `    }`,
  `    const path = opts.path.startsWith("/") ? opts.path : "/" + opts.path;`,
  `    url = new URL(util.parseOrigin(url).origin + path);`,
  `  } else {`,
  `    if (!opts) opts = typeof url === "object" ? url : {};`,
  `    url = util.parseURL(url);`,
  `  }`,
  `  const { agent, dispatcher = getGlobalDispatcher() } = opts;`,
  `  if (agent) {`,
  `    throw new InvalidArgumentError("unsupported opts.agent. Did you mean opts.client?");`,
  `  }`,
  `  return api.request.call(`,
  `    dispatcher,`,
  `    {`,
  `      ...opts,`,
  `      origin: url.origin,`,
  `      path: url.search ? url.pathname + url.search : url.pathname,`,
  `      method: opts.method || (opts.body ? "PUT" : "GET"),`,
  `    },`,
  `    handler,`,
  `  );`,
  `}`,
  `export { Agent, DecoratorHandler, RetryAgent, request };`,
  "",
].join("\n");

const slimWorkflowUndiciPlugin = {
  name: "eve-slim-workflow-undici",
  resolveId(source, importer) {
    if (
      !hasRequiredUndiciPaths ||
      source !== "undici" ||
      typeof importer !== "string" ||
      importer === SLIM_WORKFLOW_UNDICI_ID
    ) {
      return null;
    }
    if (isInsideRoot(importer, worldVercelRoot) || isInsideRoot(importer, worldLocalRoot)) {
      return SLIM_WORKFLOW_UNDICI_ID;
    }
    return null;
  },
  load(id) {
    if (id === SLIM_WORKFLOW_UNDICI_ID) {
      return slimWorkflowUndiciSource;
    }
    return null;
  },
};

export default {
  packageName: "@workflow/world-vercel",
  compiledPath: "@workflow/world-vercel",
  plugins: [slimWorkflowUndiciPlugin],
};
