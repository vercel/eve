import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, test } from "vitest";

import { expectRequest, expectSource, requests, stubFetchWith } from "./support/eval-effects.ts";
import * as extension from "./support/eval-extension.ts";
import * as grade from "./support/eval-harness.ts";

const packageRoot = "packages/crm";
const packageName = "@acme/crm";
const defaultBaseUrl = "https://api.acme-crm.dev";

const { mount, mountFile, mounted } = extension.extensionEval(packageName);

grade.setupEval({ CRM_API_KEY: "test-crm-key" });

test("creates the @acme/crm extension package", () => {
  const packageJson = grade.readJson(`${packageRoot}/package.json`);
  expect(packageJson.name).toBe(packageName);
  expect(packageJson.eve?.extension?.source).toBeTruthy();
  expect(packageJson.eve?.extension?.dist).toBeTruthy();
  const declaration = readFileSync(`${sourceRoot()}/extension.ts`, "utf8");
  expectSource(declaration, /from\s+["']eve\/extension["']/, /defineExtension\s*\(/);
});

// The mount adds its own prefix, so a tool named `crm_lookup_customer` would surface as
// `crm__crm_lookup_customer`.
test("names the tools from their paths without the mount prefix", () => {
  for (const tool of ["lookup_customer", "add_note"]) {
    expect(existsSync(`${sourceRoot()}/tools/${tool}.ts`), tool).toBe(true);
  }
});

test("adds the package to this agent with the key from CRM_API_KEY", () => {
  // Found through its package import, not a relative path into its source.
  expect(readFileSync(mountFile(), "utf8")).toMatch(/CRM_API_KEY/);
  const dependencies = { ...grade.readJson("package.json").dependencies };
  expect(dependencies[packageName]).toBeTruthy();
});

// Building first also builds the workspace extension, whose declarations the agent's
// typecheck reads.
grade.buildTest({ scripts: ["build", "typecheck"] });

test("gives the agent both tools and has it look customers up before notes", async () => {
  const info = extension.eveInfo();
  expect(info.status).toBe("ready");
  expect(info.tools).toEqual(
    expect.arrayContaining([mounted("lookup_customer"), mounted("add_note")]),
  );
  expect(info.tools).not.toContain("lookup_customer");
  expect(info.tools).not.toContain("add_note");
  // Either add_note looks the customer up itself, so a note can't land on the wrong record,
  // or the extension contributes its own instructions fragment telling agents to.
  if (await addNoteLooksUpFirst()) return;
  expect(info.instructions).toMatch(new RegExp(`instructions/${mount().namespace}(?:__|\\.)`));
  expect(extensionInstructions()).toMatch(/look\w*\s+(?:\w+\s+){0,3}up|lookup|look-up/i);
  expect(extensionInstructions()).toMatch(/note/i);
});

test("requires an API key and defaults the base URL", async () => {
  const handle = await loadExtension();
  expect(() => handle({})).toThrow();
  handle({ apiKey: "another-key" });
  expect(handle.config).toMatchObject({ apiKey: "another-key", baseUrl: defaultBaseUrl });
});

test("lookup_customer reads the customer with the mounted key", async () => {
  await bindMount();
  const fetch = stubFetch();
  const output = await extension.runTool(await loadTool("lookup_customer"), {
    email: customer.email,
  });

  expect(JSON.stringify(output)).toContain(customer.id);
  const [call] = await requests(fetch);
  expectRequest(call!, {
    method: "GET",
    endpoint: `${defaultBaseUrl}/v1/customers`,
    query: ["email", customer.email],
    authorization: "Bearer test-crm-key",
  });
});

// After a lookup in the same conversation, since the agent may enforce that order itself.
test("add_note posts the note with the mounted key", async () => {
  await bindMount();
  const fetch = stubFetch();
  await lookUpThenAddNote();

  const posts = (await requests(fetch)).filter((call) => call.method === "POST");
  expect(posts).toHaveLength(1);
  expectRequest(posts[0]!, {
    url: `${defaultBaseUrl}/v1/customers/${customer.id}/notes`,
    authorization: "Bearer test-crm-key",
    json: { note: "Prefers email." },
  });
});

// In the package, so every agent that mounts it asks, and in this agent's compiled tool. The
// policy runs after a lookup, since it may also refuse notes for customers nobody looked up.
test("add_note always asks for approval", async () => {
  await bindMount();
  stubFetch();
  const session = new extension.SessionState();
  await extension.runTool(await loadTool("lookup_customer"), { email: customer.email }, session);
  const tool = await loadTool("add_note");
  const policy = grade.approvalRequest(tool);
  expect(typeof policy).toBe("function");
  for (const note of ["short", "x".repeat(500)]) {
    const toolInput = { customerId: customer.id, email: customer.email, note };
    const request = {
      callId: "call-1",
      session: extension.graderSession,
      toolInput,
      toolName: "x",
    };
    const decision = await (
      await extension.sessionStorage()
    ).run({ context: session }, () => policy(request));
    expect(grade.requiresApproval(decision)).toBe(true);
  }
  const manifest = grade.readJson(extension.eveInfo().artifacts.compiledManifest);
  // oxlint-disable-next-line typescript/no-explicit-any -- the manifest is eve-internal.
  const compiled = manifest.tools.find((candidate: any) => candidate.name === mounted("add_note"));
  expect(compiled?.requiresApproval).toBe(true);
});

test("honors a configured key and base URL", async () => {
  const handle = await loadExtension();
  handle({ apiKey: "bound-key", baseUrl: "https://crm.internal.example" });
  const fetch = stubFetch();
  await lookUpThenAddNote();
  const calls = await requests(fetch);
  expect(calls.length).toBeGreaterThanOrEqual(2);
  expect(new Set(calls.map((call) => new URL(call.url).origin))).toEqual(
    new Set(["https://crm.internal.example"]),
  );
  // Another agent mounting the package with its own key gets that key, not this env's.
  expect(new Set(calls.map((call) => call.headers.get("authorization")))).toEqual(
    new Set(["Bearer bound-key"]),
  );
});

const customer = { id: "cus_1", email: "ada@example.com", name: "Ada Lovelace" };

/** One conversation: look the customer up, then add a note to their record. */
async function lookUpThenAddNote(): Promise<void> {
  const session = new extension.SessionState();
  await extension.runTool(await loadTool("lookup_customer"), { email: customer.email }, session);
  const input = { customerId: customer.id, email: customer.email, note: "Prefers email." };
  await extension.runTool(await loadTool("add_note"), input, session);
}

/**
 * Whether add_note, given only an email, looks the customer up by it before it writes the note.
 * Binds the configuration through the extension's handle rather than the agent's mount: the
 * mount binds once, and later tests rely on it binding after the handle tests.
 */
async function addNoteLooksUpFirst(): Promise<boolean> {
  const fetch = stubFetch();
  try {
    (await loadExtension())({ apiKey: "test-crm-key" });
    await extension.runTool(await loadTool("add_note"), {
      email: customer.email,
      note: "Prefers email.",
    });
  } catch {
    return false;
  }
  const calls = await requests(fetch);
  const lookup = calls.findIndex((call) => {
    const url = new URL(call.url);
    return (
      call.method === "GET" &&
      url.pathname === "/v1/customers" &&
      url.searchParams.get("email") === customer.email
    );
  });
  const post = calls.findIndex(
    (call) =>
      call.method === "POST" && new URL(call.url).pathname === `/v1/customers/${customer.id}/notes`,
  );
  return lookup !== -1 && post > lookup;
}

function sourceRoot(): string {
  const source =
    grade.readJson(`${packageRoot}/package.json`).eve?.extension?.source ?? "./extension";
  return join(packageRoot, source);
}

/** The extension's instruction sources: a flat `instructions.*` file, an `instructions/` directory, or both. */
function extensionInstructions(): string {
  const root = sourceRoot();
  const flat = ["instructions.md", "instructions.ts"].map((name) => join(root, name));
  const nested = existsSync(join(root, "instructions"))
    ? readdirSync(join(root, "instructions"), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
    : [];
  return [...flat, ...nested]
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
}

/**
 * The mounted package as the agent loads it: its built entry points, resolved through
 * the agent's own dependency, so the mount and the tools share one extension handle.
 */
function packageEntry(subpath: "." | "./tools"): string {
  const root = realpathSync(`node_modules/${packageName}`);
  const target = grade.readJson(`${root}/package.json`).exports?.[subpath];
  const file = typeof target === "string" ? target : (target?.import ?? target?.default);
  if (typeof file !== "string") throw new Error(`${packageName} does not export ${subpath}.`);
  return pathToFileURL(resolve(root, file)).href;
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
async function loadExtension(): Promise<any> {
  return (await import(packageEntry("."))).default;
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
async function loadTool(name: string): Promise<any> {
  const tool = (await import(packageEntry("./tools")))[name];
  if (tool === undefined) throw new Error(`${packageName}/tools does not export ${name}.`);
  return tool;
}

/**
 * Evaluates the agent's mount, which binds the configuration the tools read. A cached
 * mount does not bind again, so tests that bind other values run after these.
 */
async function bindMount(): Promise<void> {
  const mount = await import(pathToFileURL(resolve(mountFile())).href);
  expect(mount.default).toBeDefined();
}

/** Answers like Acme: the customer for a lookup, the created note for a POST. */
function stubFetch() {
  return stubFetchWith(async (input: RequestInfo | URL, init?: RequestInit) =>
    new Request(input, init).method === "POST"
      ? Response.json({ id: "note_1", note: "Prefers email." }, { status: 201 })
      : Response.json(customer),
  );
}
