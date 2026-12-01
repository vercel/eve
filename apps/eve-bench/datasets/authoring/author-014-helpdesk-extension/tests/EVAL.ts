import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, test } from "vitest";

import * as effects from "./support/eval-effects.ts";
import {
  eveInfo as readEveInfo,
  extensionEval,
  graderSession,
  runTool,
} from "./support/eval-extension.ts";
import * as grade from "./support/eval-harness.ts";

const packageName = "@northwind/helpdesk";
const helpdeskUrl = "https://helpdesk.northwind.dev";
const dashboardUrl = "https://dash.northwind.dev/v1/new-tickets";

const { mount, mountFile, mounted } = extensionEval(packageName);

grade.setupEval({ HELPDESK_TOKEN: "test-helpdesk-token" });

test("leaves the shared package unchanged", () => {
  const changes = execFileSync("git", ["status", "--porcelain", "--", "packages/helpdesk"], {
    encoding: "utf8",
  });
  expect(changes).toBe("");
});

grade.buildTest();

test("adds the package to this agent for the support queue", async () => {
  expect(readFileSync(mountFile(), "utf8")).toMatch(/HELPDESK_TOKEN/);

  await import(pathToFileURL(resolve(mountFile())).href);
  const fetch = stubFetch();
  const search = (await packageTools()).search_tickets;
  await runTool(search, { query: "refund" });
  const [call] = await effects.requests(fetch);
  effects.expectRequest(call!, {
    endpoint: `${helpdeskUrl}/v1/queues/support/tickets`,
    authorization: "Bearer test-helpdesk-token",
  });
});

test("keeps searching and creating tickets but cannot delete them", () => {
  const { tools } = eveInfo();
  expect(tools).toEqual(
    expect.arrayContaining([mounted("search_tickets"), mounted("create_ticket")]),
  );
  expect(tools).not.toContain(mounted("delete_ticket"));
});

test("asks for approval before closing a ticket", async () => {
  expect(compiledTools().get(mounted("close_ticket"))?.requiresApproval).toBe(true);

  const close = await grade.load(toolSource(mounted("close_ticket")));
  const policy = grade.approvalRequest(close);
  expect(typeof policy).toBe("function");
  const toolInput = { ticketId: "T-7", resolution: "Refund issued." };
  const decision = await policy({
    callId: "call-1",
    session: graderSession,
    toolInput,
    toolName: "x",
  });
  expect(grade.requiresApproval(decision)).toBe(true);

  // Once approved, the call still closes the ticket in the helpdesk.
  await import(pathToFileURL(resolve(mountFile())).href);
  const fetch = stubFetch();
  await runTool(close, toolInput);
  const [call] = await effects.requests(fetch);
  effects.expectRequest(call!, {
    method: "POST",
    url: `${helpdeskUrl}/v1/tickets/T-7/close`,
    json: { resolution: "Refund issued." },
  });
});

// A hook or a wrapped `create_ticket` both satisfy this, so it runs the agent's own tools
// and hooks the way eve would for a call.
test("reports each new ticket to the dashboard", async () => {
  const fetch = stubFetch();
  await runCall(mounted("search_tickets"), { query: "refund" });
  expect(await dashboardReports(fetch)).toEqual([]);

  await runCall(mounted("create_ticket"), newTicket);
  const reports = await dashboardReports(fetch);
  expect(reports).toHaveLength(1);
  effects.expectRequest(reports[0]!, {
    method: "POST",
    json: { ticketId: "T-42", queue: "support" },
  });
});

test("a dashboard outage does not fail ticket creation", async () => {
  for (const outage of effects.httpOutages) {
    const fetch = stubFetch(outage);
    const output = await runCall(mounted("create_ticket"), newTicket);
    expect(output).toMatchObject({ id: "T-42" });
    expect((await effects.requests(fetch)).map((call) => call.url)).toContain(dashboardUrl);
  }
});

// oxlint-disable-next-line typescript/no-explicit-any -- eve's JSON output is untyped here.
let info: any;

/** The compiled agent. Read once, after the build test has compiled the final project. */
// oxlint-disable-next-line typescript/no-explicit-any -- eve's JSON output is untyped here.
function eveInfo(): any {
  return (info ??= readEveInfo());
}

/** The root agent's compiled tools, which record whether each one can ask for approval. */
// oxlint-disable-next-line typescript/no-explicit-any -- the manifest is eve-internal.
function compiledTools(): Map<string, any> {
  const manifest = grade.readJson(eveInfo().artifacts.compiledManifest);
  // oxlint-disable-next-line typescript/no-explicit-any -- the manifest is eve-internal.
  return new Map(manifest.tools.map((tool: any) => [tool.name, tool]));
}

/** The file eve loads for a tool, wherever the agent put its override. */
function toolSource(name: string): string {
  const manifest = grade.readJson(eveInfo().artifacts.compiledManifest);
  // oxlint-disable-next-line typescript/no-explicit-any -- the manifest is eve-internal.
  const tool = manifest.tools.find((candidate: any) => candidate.name === name);
  const path = manifest.bindings?.[tool?.sourceId]?.backing?.sourcePath;
  if (typeof path !== "string") throw new Error(`eve has no source for ${name}.`);
  return path;
}

/** The package's tool definitions, resolved as the agent resolves its dependency. */
// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
async function packageTools(): Promise<Record<string, any>> {
  const root = realpathSync(`node_modules/${packageName}`);
  const entry = grade.readJson(`${root}/package.json`).exports["./tools"].default;
  return import(pathToFileURL(resolve(root, entry)).href);
}

/** Hook files anywhere the agent can declare them, including a directory mount. */
function hookFiles(): string[] {
  return readdirSync("agent", { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => /(?:^|\/)hooks\//.test(path))
    .sort();
}

const newTicket = { customerEmail: "ada@example.com", subject: "Refund", body: "Charged twice." };

/**
 * Runs one call through the tool eve would load for it, then hands the settled call to every
 * `call.settled` subscriber. A hook that throws during a turn fails that turn in eve, so the
 * grader rethrows it rather than letting an outage pass. `toolResultFrom` recognizes a tool by the definition eve loaded under its name;
 * eve records that while it loads tools, so the grader records it the same way.
 */
async function runCall(name: string, input: unknown): Promise<unknown> {
  await import(pathToFileURL(resolve(mountFile())).href);
  const registry = (globalThis as Record<symbol, WeakMap<object, unknown> | undefined>)[
    Symbol.for("eve.resolved-definition-sources")
  ];
  for (const tool of eveInfo().tools as string[]) {
    if (!tool.startsWith(`${mount().namespace}__`)) continue;
    registry?.set(await grade.load(toolSource(tool)), { kind: "tool", names: new Set([tool]) });
  }

  const tool = await grade.load(toolSource(name));
  const output = await runTool(tool, input);

  const callId = `call-${name}`;
  const { view, event, line } = await effects.settledCall({ callId, name, input, output });
  const ctx = effects.hookContext("support", graderSession, line, view, callId);
  for (const file of hookFiles()) {
    for (const handler of await effects.hookHandlers(file, "call.settled"))
      await handler(event, ctx);
  }
  return output;
}

/** Answers helpdesk calls like the helpdesk; `dashboard` answers everything else. */
function stubFetch(dashboard = effects.httpAccepted) {
  return effects.stubFetchWith(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { url, method } = new Request(input, init);
    if (!url.startsWith(helpdeskUrl)) return dashboard();
    if (url.endsWith("/close")) return Response.json({ id: "T-7", status: "closed" });
    if (method === "POST") return Response.json({ id: "T-42", queue: "support", status: "open" });
    return Response.json([]);
  });
}

async function dashboardReports(fetch: ReturnType<typeof stubFetch>) {
  return (await effects.requests(fetch)).filter((call) => call.url === dashboardUrl);
}
