import { createHash } from "node:crypto";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionKey } from "#context/keys.js";
import { withConnectionApproval } from "#connections/runtime/approval-scope.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createMcpSkillsFeature } from "#channels/mcp/skills.js";
import {
  createMcpStreamableHttpServer,
  defineMcpTool,
} from "#channels/mcp/streamable-http-server.js";
import { resolveConnectionValue } from "#compiler/stack/connection-definition.js";
import { McpConnectionClient } from "#connections/runtime/mcp-client.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { skillSource, type Files } from "#testing/mcp-skill-source.js";

const SERVER_URL = "https://agent.example/eve/v1/mcp";
const clients: McpConnectionClient[] = [];

const skillDoc = (name: string, description: string, body = "Body\n") =>
  `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}`;

interface WireSkill {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: { uri: string; size: number; digest: string }[] | "dynamic";
}

interface WireResult {
  skills: WireSkill[];
  skill: WireSkill;
  contents: { uri: string; text?: string; blob?: string; mimeType?: string }[];
  nextCursor?: unknown;
  ttlMs?: unknown;
  resultType?: unknown;
}

function rewriteResult(
  server: (request: Request) => Promise<Response>,
  method: string,
  rewrite: (result: WireResult, request: RecordedRequest) => void,
) {
  return async (request: Request) => {
    const rpc = (await request.clone().json()) as RecordedRequest;
    const response = await server(request);
    if (rpc.method !== method) return response;
    const body = (await response.json()) as { result: WireResult };
    rewrite(body.result, rpc);
    return Response.json(body);
  };
}

interface RecordedRequest {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

function installInMemoryMcpServer(handler: (request: Request) => Promise<Response>) {
  const requests: RecordedRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "POST") {
      const body = (await request.clone().json()) as {
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof body.method === "string") {
        requests.push({ method: body.method, params: body.params });
      }
    }
    return await handler(request);
  };
  vi.stubGlobal("fetch", fetch);
  return { requests };
}

function createSkillsServer(skills: Readonly<Record<string, Files>>) {
  return createMcpStreamableHttpServer({
    authenticate: async () => null,
    features: [createMcpSkillsFeature(skillSource(skills).source)],
    name: "eve-skills-client-test",
    version: "0.0.0",
  });
}

function createClient(
  skills?: boolean,
  overrides: Partial<import("#shared/resolved-connection.js").ResolvedConnectionDefinition> = {},
): McpConnectionClient {
  const authored = defineMcpClientConnection({
    description: "Skills MCP fixture",
    ...(skills !== undefined && { skills }),
    url: SERVER_URL,
  });
  const resolved = resolveConnectionValue(
    {
      connectionName: "knowledge",
      logicalPath: "connections/knowledge.ts",
      sourceId: "connections/knowledge",
      sourceKind: "module",
    },
    authored,
    { kind: "application" },
  );
  if (resolved.kind !== "connection") {
    throw new Error("Expected a resolved static MCP connection.");
  }
  const client = new McpConnectionClient({ ...resolved.definition, ...overrides });
  clients.push(client);
  return client;
}

function fixture(
  skills: Readonly<Record<string, Files>> | ((request: Request) => Promise<Response>) = {
    guide: { "SKILL.md": skillDoc("guide", "Guide") },
  },
  rewrites: Record<string, (result: WireResult, request: RecordedRequest) => void> = {},
) {
  let server = typeof skills === "function" ? skills : createSkillsServer(skills);
  for (const [method, rewrite] of Object.entries(rewrites)) {
    server = rewriteResult(server, method, rewrite);
  }
  const { requests } = installInMemoryMcpServer(server);
  const client = createClient(true);
  const signal = new AbortController().signal;
  const read = (name: string, path?: string) => client.readSkill(name, path, signal);
  const methods = () => requests.map(({ method }) => method).join(" ");
  return { client, requests, read, methods };
}

describe("McpConnectionClient SEP-2640 skills", () => {
  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()!.close();
    }
    vi.unstubAllGlobals();
  });

  it("restarts the entire read on bearer refresh instead of mixing manifest and file scopes", async () => {
    const entry = skillDoc("guide", "Guide");
    const before = createSkillsServer({
      guide: { "SKILL.md": entry, "references/private.md": "private" },
    });
    const after = createSkillsServer({ guide: { "SKILL.md": entry } });
    let token = "first";
    installInMemoryMcpServer(async (request) => {
      if (request.headers.get("authorization") === "Bearer second") return after(request);
      if (request.headers.get("mcp-method") === "resources/read")
        return new Response(null, { status: 401 });
      return before(request);
    });
    const client = createClient(true, {
      authorization: {
        principalType: "app",
        getToken: async () => ({ token }),
        evict: () => {
          token = "second";
        },
      },
    });
    await client.listSkills();
    expect(await client.readSkill("guide", undefined, new AbortController().signal)).toBe(entry);
  });

  it("pins one credential scope across discovery, manifest and file, then resolves it anew", async () => {
    let tenant = "first";
    const doc = skillDoc("guide", "Guide");
    const first = createSkillsServer({ guide: { "SKILL.md": doc, "private.md": "private" } });
    const second = createSkillsServer({ guide: { "SKILL.md": doc } });
    const scopes: (string | null)[] = [];
    installInMemoryMcpServer(async (request) => {
      const scope = request.headers.get("x-tenant");
      scopes.push(scope);
      if (request.headers.get("mcp-method") === "skills/get") tenant = "second";
      return scope === "first" ? first(request) : second(request);
    });
    const client = createClient(true, { headers: { "x-tenant": () => tenant } });
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      sessionId: "shared",
      auth: { current: null, initiator: null },
      turn: { id: "turn", sequence: 1 },
    });
    await contextStorage.run(ctx, async () => {
      const read = () => client.readSkill("guide", undefined, new AbortController().signal);
      expect(await read()).toContain("private.md");
      expect(scopes).toEqual(["first", "first", "first"]);
      expect(await read()).toBe(doc);
      expect(scopes.slice(3)).toEqual(["second", "second"]);
    });
  });

  it("lists skills, skips tools/list on a skills-only server, and caches until invalidated", async () => {
    const { client, requests } = fixture({
      "company-graph": {
        "SKILL.md": skillDoc("company-graph", "Query the company graph."),
        "references/schema.md": "Graph schema\n",
      },
      solo: { "SKILL.md": skillDoc("solo", "Standalone instructions.") },
    });

    await expect(client.getToolMetadata()).resolves.toEqual([]);
    const expected = [
      { name: "company-graph", description: "Query the company graph." },
      { name: "solo", description: "Standalone instructions." },
    ];
    await expect(client.listSkills()).resolves.toEqual(expected);
    await expect(client.listSkills()).resolves.toEqual(expected);

    expect(requests.map((request) => request.method)).toEqual(["server/discover", "skills/list"]);

    await client.invalidateToolMetadata();
    await expect(client.listSkills()).resolves.toHaveLength(2);
    expect(requests.filter((request) => request.method === "skills/list")).toHaveLength(2);
  });

  it("coalesces scoped listings, normalizes headers, and bypasses the cache for approvals", async () => {
    const { requests } = fixture();
    let headers: Record<string, string> = { Authorization: "Bearer first", "x-tenant": "one" };
    const client = createClient(true, { forwardPrincipal: true, headers: () => headers });
    const entries = [{ name: "guide", description: "Guide" }];
    for (const [index, principalId] of ["alice", "alice", "bob", "bob", "bob"].entries()) {
      if (index === 1) headers = { "X-Tenant": "one", authorization: "Bearer first" };
      if (index === 3) headers.authorization = "Bearer second";
      if (index === 4) headers["X-Tenant"] = "two";
      const current = {
        attributes: {},
        authenticator: "jwt-hmac",
        principalId,
        principalType: "user" as const,
      };
      const ctx = new ContextContainer();
      ctx.set(AuthKey, current);
      ctx.set(SessionKey, {
        auth: { current, initiator: current },
        sessionId: "shared",
        turn: { id: "turn", sequence: 1 },
      });
      await contextStorage.run(ctx, async () => {
        expect(await Promise.all([client.listSkills(), client.listSkills()])).toEqual([
          entries,
          entries,
        ]);
        expect(await client.readSkill("guide", undefined, new AbortController().signal)).toBe(
          skillDoc("guide", "Guide"),
        );
        expect(requests.filter((r) => r.method === "skills/list")).toHaveLength(Math.max(1, index));
        if (index === 4) {
          await withConnectionApproval("knowledge", current, () => client.listSkills());
          await client.listSkills();
          expect(requests.filter((r) => r.method === "skills/list")).toHaveLength(5);
        }
      });
    }
    expect(requests.filter((r) => r.method === "resources/read")).toHaveLength(5);
    expect(requests.some((r) => r.method === "skills/get")).toBe(false);
  });

  it.each([false, true])(
    "detaches pending listings only on explicit invalidation: %s",
    async (invalidate) => {
      const started = Promise.withResolvers<void>(),
        resume = Promise.withResolvers<void>();
      const server = createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide") } });
      let paused = false;
      const { client, requests } = fixture(async (request) => {
        if (request.headers.get("mcp-method") === "skills/list" && !paused) {
          paused = true;
          started.resolve();
          await resume.promise;
        }
        return server(request);
      });
      const pending = Promise.all([client.listSkills(), client.listSkills()]);
      await started.promise;
      try {
        expect(await client.getToolMetadata({ refresh: true })).toEqual([]);
        if (invalidate) {
          await client.invalidateToolMetadata();
          expect(await client.listSkills()).toEqual([{ name: "guide", description: "Guide" }]);
        }
      } finally {
        resume.resolve();
      }
      expect(await pending).toEqual(
        Array.from({ length: 2 }, () => [{ name: "guide", description: "Guide" }]),
      );
      await client.listSkills();
      expect(requests.filter((r) => r.method === "skills/list")).toHaveLength(invalidate ? 2 : 1);
    },
  );

  it("retries coalesced 401 listings with fresh tokens without poisoning the rejected scope", async () => {
    const server = createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide") } });
    const bearers: (string | null)[] = [];
    fixture(async (request) => {
      if (request.headers.get("mcp-method") === "skills/list") {
        bearers.push(request.headers.get("authorization"));
        if (bearers.at(-1) !== "Bearer fresh") return new Response(null, { status: 401 });
      }
      return server(request);
    });
    let token = "expired";
    const client = createClient(true, {
      authorization: {
        principalType: "app",
        getToken: async () => ({ token }),
        evict: () => {
          token = "fresh";
        },
      },
    });
    const entries = [{ name: "guide", description: "Guide" }];
    expect(await Promise.all([client.listSkills(), client.listSkills()])).toEqual([
      entries,
      entries,
    ]);
    expect(bearers[0]).toBe("Bearer expired");
    expect(bearers).toContain("Bearer fresh");
    bearers.length = 0;
    token = "expired";
    expect(await client.listSkills()).toEqual(entries);
    expect(bearers).toEqual(["Bearer expired", "Bearer fresh"]);
  });

  it("invalidates the catalog on 403 and never caches resource contents", async () => {
    let allowed = true;
    const server = createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide") } });
    const { client, methods, read } = fixture(async (request) =>
      allowed ? server(request) : new Response(null, { status: 403 }),
    );
    await client.listSkills();
    expect(await read("guide")).toBe(skillDoc("guide", "Guide"));
    allowed = false;
    await expect(read("guide")).rejects.toThrow();
    await expect(client.listSkills()).rejects.toThrow();
    expect(methods()).toBe("server/discover skills/list resources/read resources/read skills/list");
  });

  it("preserves the catalog after a typo or unlisted resource", async () => {
    const { client, requests, read } = fixture();
    await client.listSkills();
    await expect(read("guide", "../invalid")).rejects.toThrow("Invalid MCP skill name or path.");
    await expect(read("guide", "missing.md")).rejects.toThrow("Resource not listed");
    expect(await client.listSkills()).toEqual([{ name: "guide", description: "Guide" }]);
    expect(requests.filter((r) => r.method === "skills/list")).toHaveLength(1);
    expect(requests.some((r) => r.method === "resources/read")).toBe(false);
  });

  it("reuses direct lookups until their TTL expires", async () => {
    const { methods, read } = fixture({
      guide: { "SKILL.md": skillDoc("guide", "Guide"), reference: "Terms" },
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await read("guide");
      expect(await read("guide", "reference")).toBe("Terms");
      clock.mockReturnValue(now + 300_001);
      expect(await read("guide", "reference")).toBe("Terms");
      expect(methods()).toBe(
        "server/discover skills/get resources/read resources/read skills/get resources/read",
      );
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["digest", "metadata"])("refreshes stale %s once", async (field) => {
    const { client, methods, read } = fixture(undefined, {
      "skills/list": ({ skills }) => {
        if (field === "metadata") skills[0]!.frontmatter.description = "Stale";
        else if (Array.isArray(skills[0]!.resources))
          skills[0]!.resources[0]!.digest = `sha256:${"0".repeat(64)}`;
      },
    });
    await client.listSkills();
    expect(await read("guide")).toBe(skillDoc("guide", "Guide"));
    expect(methods()).toBe("server/discover skills/list resources/read skills/get resources/read");
  });

  it("reads SKILL.md with related files and reads nested resource paths verbatim", async () => {
    const graphEntry = skillDoc("company-graph", "Query the company graph.", "Use schema.md.\n");
    const soloEntry = skillDoc("solo", "Standalone instructions.", "Only entry file.\n");
    const { read } = fixture({
      "company-graph": {
        "SKILL.md": graphEntry,
        "references/queries/top.sql": "SELECT id FROM nodes LIMIT 5;\n",
        "references/schema.md": "Nodes and edges.\n",
        "references/café menu.md": "Menu",
      },
      solo: { "SKILL.md": soloEntry },
    });

    const expectedWithRelated = `${graphEntry}\n\nRelated files (text only; load with eve__skill using the same name and a path): ${JSON.stringify(["references/café menu.md", "references/queries/top.sql", "references/schema.md"])}`;
    const reads: [string, string | undefined, string][] = [
      ["company-graph", undefined, expectedWithRelated],
      ["company-graph", "SKILL.md", expectedWithRelated],
      ["company-graph", "references/schema.md", "Nodes and edges.\n"],
      ["company-graph", "references/queries/top.sql", "SELECT id FROM nodes LIMIT 5;\n"],
      ["company-graph", "references/café menu.md", "Menu"],
      ["solo", undefined, soloEntry],
    ];
    for (const [name, path, expected] of reads) {
      await expect(read(name, path), `${name}:${path}`).resolves.toBe(expected);
    }
  });

  it("round-trips encoded punctuation and treats paths as literal names", async () => {
    const description = "🔎".repeat(1024);
    const entry = skillDoc("guide", description);
    const path = "references/100% #1?.md";
    const { client, requests, read } = fixture({
      guide: {
        "SKILL.md": entry,
        [path]: "literal",
        "references/%2e%2e/note.md": "encoded once",
      },
    });
    expect(await client.listSkills()).toEqual([{ name: "guide", description }]);
    expect(await read("guide")).toContain(entry);
    await expect(read("guide", path)).resolves.toBe("literal");
    await expect(read("guide", "references/%2e%2e/note.md")).resolves.toBe("encoded once");
    await expect(read("guide", "references/%2e%2e/secret.md")).rejects.toThrow(
      "Resource not listed",
    );
    expect(requests.filter((r) => r.method === "resources/read").map((r) => r.params?.uri)).toEqual(
      [
        "skill://guide/SKILL.md",
        "skill://guide/references/100%25%20%231%3F.md",
        "skill://guide/references/%252e%252e/note.md",
      ],
    );
  });

  it("denies traversal, unsafe paths, and invalid skill names before querying the server", async () => {
    const { client, requests, read } = fixture({
      "company-graph": {
        "SKILL.md": skillDoc("company-graph", "Query the company graph."),
        "references/schema.md": "Nodes and edges.\n",
      },
      "secret-skill": {
        "SKILL.md": skillDoc("secret-skill", "Should not be reachable by traversal."),
      },
    });

    await expect(client.listSkills()).resolves.toHaveLength(2);
    requests.length = 0;

    const badReads: readonly [string, string][] = [
      ["company-graph", "../secret-skill/SKILL.md"],
      ["company-graph", "references/../SKILL.md"],
      ["company-graph", "./SKILL.md"],
      ["company-graph", "/SKILL.md"],
      ["company-graph", "references//schema.md"],
      ["company-graph", "references\\schema.md"],
      ["company-graph", "references/\u0000/secret.md"],
      ["company-graph", ""],
      ["../secret-skill", "SKILL.md"],
      ["Bad_Name", "SKILL.md"],
      ["acme/%2e%2e/refunds", "SKILL.md"],
      ["acme%2fsupport/refunds", "SKILL.md"],
      ["acme/%0a/refunds", "SKILL.md"],
      ["user@host/refunds", "SKILL.md"],
      ["https://host/refunds", "SKILL.md"],
    ];

    for (const [name, path] of badReads) {
      await expect(read(name, path), `${name}:${path}`).rejects.toThrow(
        "Invalid MCP skill name or path.",
      );
    }

    expect(requests).toEqual([]);
  });

  it("denies unlisted paths without issuing resources/read", async () => {
    const { requests, read } = fixture({
      "company-graph": {
        "SKILL.md": skillDoc("company-graph", "Query the company graph."),
        "references/schema.md": "Nodes and edges.\n",
      },
    });

    for (const path of ["references/unlisted.md", "references"]) {
      await expect(read("company-graph", path)).rejects.toThrow(
        "Resource not listed by this skill.",
      );
    }

    expect(requests.map((request) => request.method)).toEqual([
      "server/discover",
      "skills/get",
      "skills/get",
    ]);
  });

  it("rejects resources whose content mutates after the manifest digest or is binary", async () => {
    let mutableReads = 0;
    const { read } = fixture({
      "company-graph": {
        "SKILL.md": skillDoc("company-graph", "Query the company graph."),
        "assets/logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]),
        "references/mutable.md": () => {
          mutableReads += 1;
          return mutableReads === 1 ? "v1\n" : "v2\n";
        },
      },
    });

    await expect(read("company-graph", "references/mutable.md")).rejects.toThrow(
      "MCP skill resource changed; reload its manifest.",
    );
    expect(await read("company-graph")).toContain("Related files (text only;");
    await expect(read("company-graph", "assets/logo.png")).rejects.toThrow(
      "MCP skill resource is not UTF-8 text.",
    );
  });

  it.each([undefined, false])(
    "does not connect or expose skills when skills is %s",
    async (skillsOption) => {
      const { requests } = installInMemoryMcpServer(createSkillsServer({}));
      const client = createClient(skillsOption);
      const signal = new AbortController().signal;

      await expect(client.listSkills()).resolves.toEqual([]);
      await expect(client.readSkill("company-graph", undefined, signal)).rejects.toThrow(
        "MCP skills are disabled.",
      );
      expect(requests).toEqual([]);
    },
  );

  it("returns no skills and rejects reads when the server does not advertise the skills extension", async () => {
    const pingTool = defineMcpTool({
      call: async () => ({ content: [{ text: "pong", type: "text" }] }),
      definition: {
        description: "Ping",
        inputSchema: z.object({}),
        name: "ping",
      },
    });
    const { client, requests, read } = fixture(
      createMcpStreamableHttpServer({
        authenticate: async () => null,
        name: "tools-only-server",
        tools: [pingTool],
        version: "0.0.0",
      }),
    );
    await expect(client.listSkills()).resolves.toEqual([]);
    await expect(read("company-graph")).rejects.toThrow(
      "This MCP server does not advertise skills.",
    );
    expect(requests.map((request) => request.method)).toEqual(["server/discover"]);
  });

  it("isolates unsupported or malformed entries and accepts the 512-resource, 16 MiB boundary", async () => {
    const entry = skillDoc("guide", "Guide");
    const largeManifest = (skill: WireSkill) => {
      if (!Array.isArray(skill.resources)) throw new Error("Expected static resources");
      const first = skill.resources[0]!;
      skill.resources.push(
        ...Array.from({ length: 511 }, (_, index) => ({
          ...first,
          uri: `skill://guide/assets/${index}.bin`,
          size: 0,
        })),
      );
      skill.resources[1]!.size = 16 * 1024 * 1024 - first.size;
    };
    const { client, requests, read } = fixture(undefined, {
      "skills/get": ({ skill }) => largeManifest(skill),
      "skills/list": (result) => {
        const valid = result.skills[0]!;
        largeManifest(valid);
        const overCount = structuredClone(valid);
        if (Array.isArray(overCount.resources)) overCount.resources.push(overCount.resources[0]!);
        const overSize = structuredClone(valid);
        if (Array.isArray(overSize.resources)) overSize.resources[1]!.size += 1;
        result.skills.unshift(
          { ...valid, resources: "dynamic" },
          { ...valid, uri: "github://org/guide/SKILL.md" },
          { ...valid, frontmatter: { name: "guide" } },
          { ...valid, frontmatter: { name: "guide", description: " " } },
          { ...valid, uri: "skill://guide/%2e%2e/guide/SKILL.md" },
          { ...valid, uri: "skill://user@host/guide/SKILL.md" },
          overCount,
          overSize,
        );
      },
    });
    expect(await client.listSkills()).toEqual([{ name: "guide", description: "Guide" }]);
    expect(await read("guide")).toContain(entry);
    await expect(read("guide", "assets/0.bin")).rejects.toThrow("exceeds 512 KiB");
    expect(
      requests.filter(({ method }) => method === "resources/read").map(({ params }) => params?.uri),
    ).toEqual(["skill://guide/SKILL.md"]);
  });

  it.each([
    ["skills", null],
    ["nextCursor", ""],
    ["nextCursor", 7],
    ["ttlMs", -1],
    ["resultType", "partial"],
    ["nextCursor", "again"],
  ])("rejects an invalid skills/list envelope: %s=%s", async (key, value) => {
    const { client, requests } = fixture(undefined, {
      "skills/list": (result) => {
        Reflect.set(result, key, value);
      },
    });
    await expect(client.listSkills()).rejects.toThrow();
    expect(requests.filter(({ method }) => method === "skills/list").length).toBeLessThanOrEqual(2);
  });

  it.each(["description", "name", "metadata", "extra", "missing"])(
    "rejects changed manifest frontmatter: %s",
    async (field) => {
      const entry = skillDoc("guide", "Actual description").replace(
        "---\nBody",
        "metadata: {version: 1, labels: [a, b]}\n---\nBody",
      );
      const { requests, read } = fixture(
        { guide: { "SKILL.md": entry } },
        {
          "skills/get": ({ skill }) => {
            if (field === "missing") Reflect.deleteProperty(skill.frontmatter, "metadata");
            else
              skill.frontmatter[field] =
                field === "metadata" ? { version: 2, labels: ["a", "b"] } : "different";
          },
        },
      );
      await expect(read("guide")).rejects.toThrow(/frontmatter changed|name does not match/u);
      if (field === "name")
        expect(requests.some(({ method }) => method === "resources/read")).toBe(false);
    },
  );

  it("accepts base64 text including unknown file types and compares frontmatter independent of key order", async () => {
    const entry = skillDoc("guide", "Guide").replace(
      "---\nBody",
      "metadata: {version: 1, labels: [a, b]}\n---\nBody",
    );
    const { read } = fixture(
      { guide: { "SKILL.md": entry, "query.custom": "SELECT 'café';" } },
      {
        "skills/get": ({ skill }) => {
          skill.frontmatter = {
            metadata: { labels: ["a", "b"], version: 1 },
            description: "Guide",
            name: "guide",
          };
        },
        "resources/read": ({ contents }) => {
          const item = contents[0]!;
          item.blob = Buffer.from(item.text!).toString("base64");
          Reflect.deleteProperty(item, "text");
          item.mimeType = "application/octet-stream";
        },
      },
    );
    expect(await read("guide")).toContain(entry);
    expect(await read("guide", "query.custom")).toBe("SELECT 'café';");
  });

  it.each([
    ["invalid UTF-8", Buffer.from([0xc3, 0x28]), "not UTF-8"],
    ["NUL", Buffer.from([0x61, 0x00]), "not a supported text"],
    ["digest mismatch", Buffer.from("changed"), "resource changed"],
    ["size mismatch", Buffer.from("longer"), "resource changed"],
    ["oversized blob", Buffer.alloc(512 * 1024 + 3, 0x61), "exceeds 512 KiB"],
    ["oversized text", Buffer.alloc(512 * 1024 + 1, 0x61), "exceeds 512 KiB"],
  ])("verifies raw bytes before decoding: %s", async (label, bytes, error) => {
    const { requests, read } = fixture(
      { guide: { "SKILL.md": skillDoc("guide", "Guide"), reference: "text" } },
      {
        "skills/get": ({ skill }) => {
          if (!Array.isArray(skill.resources)) throw new Error("Expected resources");
          const file = skill.resources.find(({ uri }) => uri.endsWith("/reference"))!;
          if (!label.startsWith("oversized")) file.size = bytes.length;
          if (label !== "digest mismatch")
            file.digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
          if (label === "size mismatch") file.size -= 1;
        },
        "resources/read": ({ contents }) => {
          if (label === "oversized text") contents[0]!.text = bytes.toString();
          else {
            Reflect.deleteProperty(contents[0]!, "text");
            contents[0]!.blob = bytes.toString("base64");
          }
        },
      },
    );
    await expect(read("guide", "reference")).rejects.toThrow(error);
    expect(requests.some(({ method }) => method === "resources/read")).toBe(true);
  });

  it("preserves distinct nested URI identities when skill names collide", async () => {
    const roots = [
      "refunds",
      "acme/billing/refunds",
      "acme/support/refunds",
      "acme/%62illing/refunds",
    ];
    const entry = skillDoc("refunds", "Refunds");
    const contents = new Map<string, string>();
    const skills = roots.map((root) => ({
      uri: `skill://${root}/SKILL.md`,
      frontmatter: { name: "refunds", description: "Refunds" },
      resources: Object.entries({ "SKILL.md": entry, "references/note": root }).map(
        ([path, text]) => {
          const uri = `skill://${root}/${path}`;
          contents.set(uri, text);
          return {
            uri,
            size: Buffer.byteLength(text),
            digest: `sha256:${createHash("sha256").update(text).digest("hex")}`,
          };
        },
      ),
    }));
    const server = createSkillsServer({ refunds: { "SKILL.md": entry } });
    const { client, requests, read } = fixture(async (request) => {
      const rpc = (await request.clone().json()) as RecordedRequest & { id: number };
      let result;
      if (rpc.method === "skills/list") result = { skills, resultType: "complete", ttlMs: 60_000 };
      else if (rpc.method === "skills/get") {
        const skill = skills.find(({ uri }) => uri === rpc.params?.uri);
        if (!skill) throw new Error("Unexpected skill origin");
        result = { skill };
      } else if (rpc.method === "resources/read") {
        const uri = String(rpc.params?.uri);
        const text = contents.get(uri);
        if (text === undefined) throw new Error("Unexpected skill resource");
        result = { contents: [{ uri, text }] };
      } else return server(request);
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { resultType: "complete", ...result },
      });
    });
    expect((await client.listSkills()).map(({ name }) => name)).toEqual(roots);
    for (const name of roots) {
      expect(await read(name)).toContain(entry);
      expect(await read(name, "references/note")).toBe(name);
    }
    expect(
      requests.filter(({ method }) => method === "skills/get").map(({ params }) => params?.uri),
    ).toEqual([]);
  });

  it("paginates skills/list and rejects manifests referencing URIs outside the skill root", async () => {
    const server = createSkillsServer({
      alpha: { "SKILL.md": skillDoc("alpha", "First skill.") },
      beta: { "SKILL.md": skillDoc("beta", "Second skill.") },
    });
    const { client, requests, read } = fixture(
      async (request) => {
        const rpc = (await request.clone().json()) as RecordedRequest;
        if (rpc.params) Reflect.deleteProperty(rpc.params, "cursor");
        return server(new Request(request, { method: "POST", body: JSON.stringify(rpc) }));
      },
      {
        "skills/list": (result, { params }) => {
          if (params?.cursor === undefined) {
            result.skills = result.skills.slice(0, 1);
            result.nextCursor = "page-2";
          } else result.skills = result.skills.slice(1);
        },
        "skills/get": ({ skill }) => {
          if (!Array.isArray(skill.resources)) throw new Error("Expected resources");
          skill.resources.push({
            digest: `sha256:${"0".repeat(64)}`,
            size: 7,
            uri: skill.uri.includes("alpha")
              ? "skill://other/secret.md"
              : "skill://beta/../other/secret.md",
          });
        },
      },
    );

    await expect(client.listSkills()).resolves.toEqual([
      { name: "alpha", description: "First skill." },
      { name: "beta", description: "Second skill." },
    ]);
    await client.invalidateToolMetadata();
    for (const name of ["alpha", "beta"]) {
      await expect(read(name, "SKILL.md")).rejects.toThrow("Invalid MCP skill resource manifest.");
    }
    expect(requests.map((request) => request.method)).toEqual([
      "server/discover",
      "skills/list",
      "skills/list",
      "skills/get",
      "skills/get",
    ]);
  });
});
