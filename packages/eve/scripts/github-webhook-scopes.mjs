import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const UNSCOPED_EVENTS = new Set([
  "ping",
  "security_advisory",
  "installation",
  "installation_repositories",
  "installation_target",
]);
const scopesModulePath = join(
  packageRoot,
  "src",
  "public",
  "channels",
  "github",
  "webhook-scopes.ts",
);

export function deriveWebhookScopes() {
  const document = require("@octokit/openapi-webhooks/generated/api.github.com.json");

  const resolve = (schema) => {
    if (schema === undefined) return [];
    if (schema.$ref !== undefined) {
      const name = schema.$ref.replace("#/components/schemas/", "");
      return resolve(document.components.schemas[name]);
    }
    const branches = [...(schema.allOf ?? []), ...(schema.oneOf ?? []), ...(schema.anyOf ?? [])];
    return [schema, ...branches.flatMap(resolve)];
  };
  const properties = (schema) => {
    const merged = new Map();
    for (const part of resolve(schema)) {
      for (const [name, child] of Object.entries(part.properties ?? {})) {
        merged.set(name, [...(merged.get(name) ?? []), child]);
      }
    }
    return merged;
  };
  const items = (schema) => resolve(schema).flatMap((part) => resolve(part.items));
  const hasNumber = (schemas) => schemas.some((schema) => properties(schema).has("number"));
  const listsPullRequests = (children) => children.some((child) => hasNumber(items(child)));

  const scopes = {};
  for (const operation of Object.values(document.webhooks)) {
    const name = operation.post.operationId
      .replace("/sample.collected", "")
      .replace("/", ".")
      .replaceAll("-", "_");
    const payload = operation.post.requestBody.content["application/json"].schema;
    const top = properties(payload);
    const types = operation.post["x-github"]["supported-webhook-types"];
    if (UNSCOPED_EVENTS.has(name.split(".")[0])) continue;
    if (!types.some((type) => ["repository", "organization", "app"].includes(type))) continue;
    if (!top.has("repository") && !top.has("organization")) continue;

    const numbers = new Set();
    for (const [key, children] of top) {
      if ((key === "issue" || key === "pull_request") && hasNumber(children)) numbers.add(key);
      if (key === "pull_requests" && listsPullRequests(children)) numbers.add(key);
      for (const nested of properties({ allOf: children }).get("pull_requests") ?? []) {
        if (hasNumber(items(nested))) numbers.add(`${key}.pull_requests`);
      }
    }
    scopes[name] = { repo: top.has("repository"), numbers: [...numbers].sort() };
  }
  return Object.fromEntries(Object.entries(scopes).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function renderWebhookScopes(scopes) {
  const bareEvents = [];
  const actionEvents = new Map();
  const accountOnly = new Set();
  const numberPaths = new Map();
  const repositories = new Map();
  for (const [name, scope] of Object.entries(scopes)) {
    const [prefix, ...actions] = name.split(".");
    if (actions.length === 0) {
      bareEvents.push(prefix);
      continue;
    }
    const group = actionEvents.get(prefix) ?? [];
    group.push(actions.join("."));
    actionEvents.set(prefix, group);
    const seenRepo = repositories.get(prefix);
    if (seenRepo !== undefined && seenRepo !== scope.repo)
      throw new Error(`inconsistent repository scope for ${prefix}`);
    repositories.set(prefix, scope.repo);
    if (!scope.repo) accountOnly.add(prefix);
    if (scope.numbers.length > 0) {
      const seenNumbers = numberPaths.get(prefix);
      if (seenNumbers !== undefined && seenNumbers.join() !== scope.numbers.join())
        throw new Error(`inconsistent number paths for ${prefix}`);
      numberPaths.set(prefix, scope.numbers);
    }
  }
  const sorted = ([a], [b]) => (a < b ? -1 : 1);
  const quote = (value) => JSON.stringify(value);
  return [
    "export const BARE_EVENTS = [",
    ...[...bareEvents].sort().map((name) => `  ${quote(name)},`),
    "] as const;",
    "",
    "export const ACTION_EVENTS = {",
    ...[...actionEvents.entries()]
      .sort(sorted)
      .map(([prefix, actions]) => `  ${prefix}: ${quote([...actions].sort().join(" "))},`),
    "} as const;",
    "",
    "export const ACCOUNT_ONLY: readonly string[] = [",
    ...[...accountOnly].sort().map((prefix) => `  ${quote(prefix)},`),
    "];",
    "",
    "export const NUMBER_PATHS: Readonly<Record<string, readonly string[]>> = {",
    ...[...numberPaths.entries()]
      .sort(sorted)
      .map(([prefix, paths]) => `  ${prefix}: [${paths.map(quote).join(", ")}],`),
    "};",
    "",
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await writeFile(scopesModulePath, renderWebhookScopes(deriveWebhookScopes()));
}
