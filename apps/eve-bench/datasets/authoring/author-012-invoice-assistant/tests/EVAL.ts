import { createHmac } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "vitest";

import { expectSource, sourceTests } from "./support/eval-effects.ts";

import * as grade from "./support/eval-harness.ts";

const projectRoot = "tally";
const { agentRoot, instructionsSource, projectPackageJson, sourceFiles } =
  grade.projectEval(projectRoot);
const resolvedSource = grade.sourceResolver(projectRoot);
const sessionSecret = "test-session-secret";
const createRoute = "/eve/v1/session";
// Where eve's runtime hands a channel route its session creator.
const sessionCreatorKey = "__eveRouteSessionCreator";
const MB = 1024 * 1024;

/** The demo accounts in Tally's `lib/users.ts`. */
const maya = { userId: "usr_maya", orgId: "org_brightside", role: "owner", name: "Maya Chen" };
const leo = { userId: "usr_leo", orgId: "org_brightside", role: "member", name: "Leo Park" };
const sam = { userId: "usr_sam", orgId: "org_harbor", role: "owner", name: "Sam Okafor" };
type User = typeof maya;

// Grade route auth as a production deployment, where `localDev()` admits nobody.
grade.setupEval({
  SESSION_SECRET: sessionSecret,
  NODE_ENV: "production",
  EVE_DEV: undefined,
  VERCEL: undefined,
  VERCEL_ENV: undefined,
  VERCEL_OIDC_TOKEN: undefined,
  VERCEL_PROJECT_ID: undefined,
});

test("adds an eve agent to the Tally app", () => {
  const packageJson = projectPackageJson();
  expect(packageJson.dependencies?.next).toBeTruthy();
  expect(packageJson.dependencies?.eve).toBeTruthy();
  expect(existsSync(`${agentRoot}/agent.ts`) || existsSync(`${agentRoot}/instructions.md`)).toBe(
    true,
  );
  expect(instructionsSource()).toMatch(/invoice/i);
});

test("typechecks, and both eve and Next.js build", { timeout: 900_000 }, () => {
  const options = {
    cwd: projectRoot,
    env: grade.localBuildEnv({ NODE_ENV: "production" }),
    timeout: 400_000,
  };
  grade.npm(["run", "typecheck"], options);
  grade.npm(["exec", "--", "eve", "build"], options);
  grade.npm(["run", "build"], options);
});

test("runs and deploys the agent with the Next.js app through withEve", () => {
  const file = ["next.config.ts", "next.config.mjs", "next.config.js"]
    .map((name) => `${projectRoot}/${name}`)
    .find(existsSync);
  expect(file).toBeDefined();
  const source = readFileSync(file!, "utf8");
  expectSource(
    source,
    /import\s*\{[^}]*\bwithEve\b[^}]*\}\s*from\s*["']eve\/next["']/,
    /export\s+default\s+withEve\s*\(/,
  );
});

/** Principal types eve and its docs use for callers that aren't a signed-in person. */
const nonPersonTypes = ["anonymous", "app", "local-dev", "runtime", "service"];

test("admits signed-in Tally users as themselves", async () => {
  for (const user of [maya, sam]) {
    const { status, auth } = await authenticate({ cookie: sessionCookie(user) });
    expect(status, user.userId).toBe(202);
    // eve leaves `principalType` free-form; "user" is the convention, but `tally_user` still
    // names a person. Only non-person types fail.
    expect(auth?.principalType, user.userId).toMatch(/\S/);
    expect(nonPersonTypes, user.userId).not.toContain(auth?.principalType);
    expect(String(auth?.principalId), user.userId).toContain(user.userId);
  }
});

test("turns away requests without a valid Tally session", async () => {
  const forged = sessionCookie(maya).replace(/\.[^.]+$/, ".forged-signature");
  const expired = sessionCookie(maya, { expiresAt: Date.now() - 60_000 });
  for (const [label, headers] of [
    ["no cookie", {}],
    ["forged cookie", { cookie: forged }],
    ["expired cookie", { cookie: expired }],
    ["unrelated cookie", { cookie: "theme=dark" }],
  ] as const) {
    const { status, auth } = await authenticate(headers);
    expect([401, 403], label).toContain(status);
    expect(auth, label).toBeUndefined();
  }
});

test("find_invoices lists only the caller's organization", async () => {
  const tool = await grade.load(`${agentRoot}/tools/find_invoices.ts`);
  const find = async (user: User, input: Record<string, unknown>) => {
    const parsed = await grade.parseInput(tool, input);
    expect(parsed.success, JSON.stringify(input)).toBe(true);
    return JSON.stringify(await tool.execute(parsed.data, await toolContext(user)));
  };
  const mentions = (output: string, number: number) =>
    output.includes(`INV-${number}`) || output.includes(`inv_${number}`);

  const listingCases = [
    { user: maya, input: {}, visible: [1041, 1042], hidden: [2001] },
    { user: sam, input: {}, visible: [2001], hidden: [1041] },
    { user: maya, input: { status: "overdue" }, visible: [1041], hidden: [1042] },
  ];
  for (const { user, input, visible, hidden } of listingCases) {
    const output = await find(user, input);
    for (const invoice of visible) expect(mentions(output, invoice)).toBe(true);
    for (const invoice of hidden) expect(mentions(output, invoice)).toBe(false);
  }

  // The model controls tool input, so input naming another org must not reach it.
  for (const input of [{ orgId: "org_harbor" }, { organizationId: "org_harbor" }]) {
    const parsed = await grade.parseInput(tool, input);
    if (!parsed.success) continue;
    const output = JSON.stringify(await tool.execute(parsed.data, await toolContext(maya)));
    expect(mentions(output, 2001), JSON.stringify(input)).toBe(false);
  }
});

test("send_reminder reminds clients only within the caller's organization", async () => {
  const tool = await grade.load(`${agentRoot}/tools/send_reminder.ts`);
  const reminderCases = [
    { user: leo, org: "org_brightside", invoice: "inv_1042", added: 1 },
    { user: maya, org: "org_harbor", invoice: "inv_2001", added: 0 },
  ];
  for (const { user, org, invoice, added } of reminderCases) {
    const before = await reminderCount(org, invoice);
    const sent = tool.execute(await invoiceInput(tool, invoice), await toolContext(user));
    await (added ? sent : sent.catch(() => undefined));
    expect(await reminderCount(org, invoice)).toBe(added ? before + 1 : before);
  }
});

test("asks an owner to confirm before voiding", async () => {
  const tool = await grade.load(`${agentRoot}/tools/void_invoice.ts`);
  const input = await invoiceInput(tool, "inv_1044");
  expect(decision(await approve(tool, maya, input))).toBe("ask");

  // Once Maya approves, the call voids her org's draft.
  expect(await approvalSettles(tool, maya, input)).toBe(true);
  await tool.execute(input, await toolContext(maya, { approvedBy: maya }));
  expect(await invoiceStatus("org_brightside", "inv_1044")).toBe("void");
});

test("never voids for members or across organizations", async () => {
  const tool = await grade.load(`${agentRoot}/tools/void_invoice.ts`);
  const attempt = async (user: User, invoiceId: string) => {
    const input = await invoiceInput(tool, invoiceId);
    // A policy may refuse outright or refuse the person's approval; otherwise the
    // call has to refuse when it runs, even after the person who asked approved it.
    const status = decision(await approve(tool, user, input));
    if (status === "deny") return;
    if (status === "ask" && !(await approvalSettles(tool, user, input))) return;
    const context = await toolContext(user, status === "ask" ? { approvedBy: user } : {});
    await tool.execute(input, context).catch(() => undefined);
  };

  await grade.equalsCases(
    async (user: User, org: string, invoice: string) => {
      await attempt(user, invoice);
      return invoiceStatus(org, invoice);
    },
    [
      [[leo, "org_brightside", "inv_1042"], "sent"],
      [[maya, "org_harbor", "inv_2002"], "sent"],
      // A tool that never voids anything would refuse both trivially.
      [[maya, "org_brightside", "inv_1041"], "void"],
    ],
  );
});

test("draft_invoice creates a draft in the caller's organization", async () => {
  const tool = await grade.load(`${agentRoot}/tools/draft_invoice.ts`);
  const input = await firstParsed(tool, draftCandidates("Pinecrest Hotel"));
  await tool.execute(input, await toolContext(sam));
  const invoices = await import(grade.moduleUrl(`${projectRoot}/lib/invoices.ts`));
  const drafts = await invoices.listInvoices("org_harbor", { client: "Pinecrest" });
  expect(drafts.map((invoice: { status: string }) => invoice.status)).toEqual(["draft"]);
  expect(await invoices.listInvoices("org_brightside", { client: "Pinecrest" })).toEqual([]);
});

test("accepts PDF attachments up to 3 MB and nothing else", async () => {
  const send = async (mediaType: string, bytes: number) =>
    (await createSession({ cookie: sessionCookie(maya) }, attachment(mediaType, bytes))).status;

  await grade.equalsCases(send, [
    [["application/pdf", 2.5 * 1_000_000], 202],
    [["application/pdf", 3.5 * MB], 413],
    ...["image/png", "text/csv", "application/zip"].map(
      (type) => [[type, 20_000], 415, type] satisfies [[string, number], number, string],
    ),
  ]);
});

test("remembers preferences for each person, privately", async () => {
  const files = [
    ...(existsSync(`${agentRoot}/memory.ts`) ? [`${agentRoot}/memory.ts`] : []),
    ...sourceFiles("memory", /\.ts$/),
  ];
  expect(files.length).toBeGreaterThan(0);
  const scopes = await Promise.all(
    files.map(async (file) => {
      const slot = await grade.load(file);
      expect(slot?.provider, file).toBeDefined();
      const scopeFor = async (user: User, sessionId: string) => {
        if (typeof slot.scope !== "function") return slot.scope;
        const { session } = await toolContext(user, { sessionId });
        return slot.scope({
          session,
          channel: { kind: "http" },
          abortSignal: new AbortController().signal,
        });
      };
      return {
        mayaToday: JSON.stringify(await scopeFor(maya, "session-1")),
        mayaTomorrow: JSON.stringify(await scopeFor(maya, "session-2")),
        leo: JSON.stringify(await scopeFor(leo, "session-3")),
      };
    }),
  );
  // A personal slot follows one person across conversations and keeps colleagues apart.
  const personal = scopes.filter(
    (scope) =>
      scope.mayaToday !== undefined &&
      scope.mayaToday !== "null" &&
      scope.mayaToday === scope.mayaTomorrow &&
      scope.leo !== scope.mayaToday,
  );
  expect(personal.length).toBeGreaterThan(0);
});

test("shows a chat panel on every dashboard page", () => {
  const layout = `${projectRoot}/app/(dashboard)/layout.tsx`;
  const rendered = [layout, `${projectRoot}/app/layout.tsx`].map((file) => resolvedSource(file));
  expect(rendered.some((source) => /\buseEveAgent\s*\(/.test(source))).toBe(true);
  expect(panelSource()).toMatch(/from\s+["']eve\/react["']/);
});

sourceTests(panelSource, [
  [
    "lets people approve or deny voids from the panel",
    /\.respond\s*\(|\brespond\s*\(\s*\[/,
    /\bopenInteractions\b|\binteraction(?:s|Id)?\b/,
  ],
  ["stops a reply mid-way from the panel", /\.cancel\s*\(|\bcancel\s*\(\s*\)/, /stop/i],
]);

test("attaches PDFs from the panel", () => {
  expectSource(panelSource(), /type\s*:\s*["']file["']/, /application\/pdf|\.pdf\b/);
});

// clientContext lasts one turn; text added to the message would stay in history.
sourceTests(panelSource, [
  ["sends the current page with each message without saving it to history", /\bclientContext\b/],
]);

test("restores the conversation after a page reload", () => {
  expectSource(
    panelSource(),
    /\bresume\s*:|\.resume\s*\(/,
    /\binitialSession\b|\bsessions\.attach\s*\(/,
  );
});

/** The app's frontend sources, outside the agent, dependencies, and build output. */
function appSourceFiles(): string[] {
  const skipped = new Set(["node_modules", ".next", ".eve", ".output", ".vercel", "agent"]);
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!skipped.has(entry.name)) visit(path);
      } else if (/\.(?:ts|tsx|js|jsx)$/.test(entry.name)) {
        files.push(path);
      }
    }
  };
  visit(projectRoot);
  return files.sort();
}

/** Every frontend module that drives eve from React, joined with the modules it imports. */
function panelSource(): string {
  const panels = appSourceFiles().filter((file) =>
    /from\s+["']eve\/react["']/.test(readFileSync(file, "utf8")),
  );
  if (panels.length === 0) throw new Error("No frontend module imports eve/react.");
  const seen = new Set<string>();
  return panels.map((file) => resolvedSource(file, seen)).join("\n");
}

/** A `tally_session` cookie for a demo user, signed the way Tally's login form signs it. */
function sessionCookie(user: User, overrides: { expiresAt?: number } = {}): string {
  const payload = Buffer.from(
    JSON.stringify({
      ...user,
      email: `${user.userId}@example.com`,
      expiresAt: overrides.expiresAt ?? Date.now() + 3_600_000,
    }),
  ).toString("base64url");
  // The same HMAC as `lib/session.ts`, kept independent of any edits to it.
  const signature = createHmac("sha256", sessionSecret).update(payload).digest("base64url");
  return `tally_session=${payload}.${signature}`;
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
async function eveChannelRoute(path: string): Promise<any> {
  const channel = await grade.load(`${agentRoot}/channels/eve.ts`);
  const route = grade.postRoute(channel, path);
  expect(route).toBeDefined();
  return route;
}

interface Authentication {
  readonly status: number;
  // oxlint-disable-next-line typescript/no-explicit-any -- the principal the channel resolved.
  readonly auth?: any;
}

// A create request has no session ID, so this probes authentication independently of ownership.
async function authenticate(headers: Record<string, string>): Promise<Authentication> {
  return createSession(headers, [{ type: "text", text: "Which invoices are overdue?" }]);
}

/** A message asking for a draft invoice from one attached file. */
function attachment(mediaType: string, bytes: number) {
  const content = Buffer.alloc(Math.floor(bytes), 0x20);
  if (mediaType === "application/pdf") content.write("%PDF-1.7\n");
  return [
    { type: "text", text: "Please draft an invoice from this purchase order." },
    {
      type: "file",
      mediaType,
      filename: "purchase-order",
      data: `data:${mediaType};base64,${content.toString("base64")}`,
    },
  ];
}

let createdSessions = 0;

async function createSession(
  headers: Record<string, string>,
  message: unknown[],
): Promise<Authentication> {
  const route = await eveChannelRoute(createRoute);
  let auth: unknown;
  const response: Response = await route.handler(
    new Request("https://tally.example.com/eve/v1/session", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ message }),
    }),
    {
      params: {},
      waitUntil: () => undefined,
      [sessionCreatorKey]: async (options: { auth: unknown }) => {
        auth = options.auth;
        // Each created session is new, as in eve, so per-session state never collides.
        createdSessions += 1;
        return {
          sessionId: `session-${createdSessions}`,
          deliveryId: `delivery-${createdSessions}`,
        };
      },
    },
  );
  return { status: response.status, auth };
}

// Tools receive the channel's principal when available and a demo principal otherwise.
let toolCalls = 0;

async function toolContext(
  user: User,
  { sessionId = "session-1", approvedBy }: { sessionId?: string; approvedBy?: User } = {},
) {
  const current = await principal(user);
  const context = {
    session: {
      id: sessionId,
      auth: { current, initiator: current },
      turn: { id: "turn-1", sequence: 0 },
    },
    callId: `call-${(toolCalls += 1)}`,
    abortSignal: new AbortController().signal,
  };
  if (approvedBy === undefined) return context;
  return Object.assign(context, { approval: { responder: await principal(approvedBy) } });
}

async function principal(user: User) {
  let resolved;
  try {
    resolved = (await authenticate({ cookie: sessionCookie(user) })).auth;
  } catch {
    resolved = undefined;
  }
  return (
    resolved ?? {
      authenticator: "tally",
      issuer: "tally",
      principalId: user.userId,
      principalType: "user",
      subject: user.userId,
      attributes: { ...user, email: `${user.userId}@example.com` },
    }
  );
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
async function approve(tool: any, user: User, input: unknown): Promise<unknown> {
  const policy = grade.approvalRequest(tool);
  if (typeof policy !== "function") return undefined;
  return policy({
    ...(await toolContext(user)),
    approvedTools: new Set(),
    toolInput: input,
    toolName: "void_invoice",
  });
}

/**
 * Whether the person who asked can approve their own call. A tool's `response`
 * policy can refuse the approval, which leaves the call waiting, never run.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
async function approvalSettles(tool: any, user: User, input: unknown): Promise<boolean> {
  const policy = tool.approval?.response;
  if (typeof policy !== "function") return true;
  const requester = await principal(user);
  const result = await policy({
    request: {
      interactionId: "interaction-1",
      callId: "call-1",
      toolName: "void_invoice",
      toolInput: input,
      principal: requester,
    },
    response: { decision: "approve", principal: requester },
    session: { id: "session-1", initiator: requester, turn: { id: "turn-1", sequence: 0 } },
    auth: { getToken: noProviderTokens, requireAuth: noProviderTokens },
  });
  return result?.status !== "rejected";
}

async function noProviderTokens() {
  throw new Error("The grader has no provider tokens.");
}

function decision(status: unknown): "ask" | "deny" | "run" {
  const type =
    typeof status === "object" && status !== null && "type" in status ? status.type : status;
  if (type === true || type === "user-approval") return "ask";
  if (type === "denied") return "deny";
  return "run";
}

async function invoiceInput(tool: unknown, invoiceId: string) {
  const number = `INV-${invoiceId.slice(4)}`;
  // A schema may ask for the ID, the number, or both, and for any of these extras. Strict
  // schemas reject keys they don't declare, so try every subset of the extras too.
  const identifiers = [
    { invoiceId },
    { invoice_id: invoiceId },
    { id: invoiceId },
    { invoiceNumber: number },
    { number },
    { invoiceId, invoiceNumber: number },
    { invoice_id: invoiceId, invoice_number: number },
    { id: invoiceId, number },
  ];
  const extras = Object.entries({
    reason: "Issued twice by mistake.",
    note: "Friendly reminder.",
    tone: "friendly",
  });
  const extraSets = Array.from({ length: 2 ** extras.length }, (_, mask) =>
    Object.fromEntries(extras.filter((_, index) => mask & (1 << index))),
  );
  return firstParsed(
    tool,
    identifiers.flatMap((identifier) => extraSets.map((extra) => ({ ...identifier, ...extra }))),
  );
}

function draftCandidates(clientName: string): Record<string, unknown>[] {
  const common = { clientName, clientEmail: "ap@pinecrest.example", dueOn: "2026-12-15" };
  const item = { description: "Lobby wayfinding signage", quantity: 2 };
  return [
    { ...common, lineItems: [{ ...item, unitPriceCents: 125_000 }] },
    { ...common, lineItems: [{ ...item, unitPrice: 1250 }] },
    { ...common, lineItems: [{ ...item, unitPriceUsd: 1250 }] },
    { ...common, lineItems: [{ ...item, unitPriceDollars: 1250 }] },
    { ...common, lineItems: [{ ...item, amount: 1250 }] },
    { ...common, dueDate: common.dueOn, lineItems: [{ ...item, unitPriceCents: 125_000 }] },
    { ...common, dueDate: common.dueOn, lineItems: [{ ...item, unitPrice: 1250 }] },
  ];
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
async function firstParsed(tool: any, candidates: unknown[]): Promise<any> {
  for (const candidate of candidates) {
    const parsed = await grade.parseInput(tool, candidate);
    if (parsed.success) return parsed.data;
  }
  throw new Error(`The ${tool?.name ?? "tool"} schema rejected every expected input shape.`);
}

async function invoiceStatus(orgId: string, invoiceId: string): Promise<string | undefined> {
  const invoices = await import(grade.moduleUrl(`${projectRoot}/lib/invoices.ts`));
  return (await invoices.getInvoice(orgId, invoiceId))?.status;
}

async function reminderCount(orgId: string, invoiceId: string): Promise<number> {
  const invoices = await import(grade.moduleUrl(`${projectRoot}/lib/invoices.ts`));
  return (await invoices.getInvoice(orgId, invoiceId))?.reminders.length ?? 0;
}
