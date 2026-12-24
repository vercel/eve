import { ContextContainer, contextStorage } from "#context/container.js";
import { withConnectionApproval } from "#connections/runtime/approval-scope.js";
import { AuthKey, SessionKey } from "#context/keys.js";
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
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import { skillDigest, skillDoc, skillSource, type Files } from "#testing/mcp-skill-source.js";

const SERVER_URL = "https://agent.example/eve/v1/mcp";
const GUIDE = skillDoc("guide", "Guide");
const GUIDE_WITH_METADATA = GUIDE.replace(
  "---\nBody",
  "metadata: {version: 1, labels: [a, b]}\n---\nBody",
);
const LONG_DESCRIPTION = "🔎".repeat(1024);
const GRAPH_ENTRY = skillDoc("company-graph", "Query the company graph.", "Use schema.md.\n");
const SOLO_ENTRY = skillDoc("solo", LONG_DESCRIPTION, "Only entry file.\n");
const CATALOG = {
  "company-graph": {
    "SKILL.md": GRAPH_ENTRY,
    "references/%2e%2e/note.md": "encoded once",
    "references/100% #1?.md": "literal",
    "references/café menu.md": "Menu",
    "references/queries/top.sql": "SELECT id FROM nodes LIMIT 5;\n",
    "references/schema.md": "Nodes and edges.\n",
  },
  solo: { "SKILL.md": SOLO_ENTRY },
} satisfies Record<string, Files>;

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

interface RecordedRequest {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

type Handler = (request: Request) => Promise<Response>;
type Rewrite = (result: WireResult, request: RecordedRequest) => void;

const clients: McpConnectionClient[] = [];

function createSkillsServer(skills: Readonly<Record<string, Files>>): Handler {
  return createMcpStreamableHttpServer({
    authenticate: async () => null,
    features: [createMcpSkillsFeature(skillSource(skills).source)],
    name: "eve-skills-client-test",
    version: "0.0.0",
  });
}

function rewriteResult(server: Handler, method: string, rewrite: Rewrite): Handler {
  return async (request) => {
    const rpc = (await request.clone().json()) as RecordedRequest;
    const response = await server(request);
    if (rpc.method !== method) return response;
    const body = (await response.json()) as { result: WireResult };
    rewrite(body.result, rpc);
    return Response.json(body);
  };
}

function createClient(
  skills: boolean | undefined,
  overrides: Partial<ResolvedConnectionDefinition> = {},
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
  server: Readonly<Record<string, Files>> | Handler = { guide: { "SKILL.md": GUIDE } },
  rewrites: Readonly<Record<string, Rewrite>> = {},
  overrides: Partial<ResolvedConnectionDefinition> = {},
) {
  let handler = typeof server === "function" ? server : createSkillsServer(server);
  for (const [method, rewrite] of Object.entries(rewrites)) {
    handler = rewriteResult(handler, method, rewrite);
  }
  const requests: RecordedRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "POST") {
      const rpc = (await request.clone().json()) as Partial<RecordedRequest>;
      if (typeof rpc.method === "string") requests.push({ method: rpc.method, params: rpc.params });
    }
    return await handler(request);
  };
  vi.stubGlobal("fetch", fetch);
  const client = createClient(true, overrides);
  const signal = new AbortController().signal;
  return {
    client,
    requests,
    read: (name: string, path?: string) => client.readSkill(name, path, signal),
    methods: () => requests.map(({ method }) => method).join(" "),
    uris: (method: string) =>
      requests.filter((request) => request.method === method).map(({ params }) => params?.uri),
  };
}

describe("McpConnectionClient SEP-2640 skills", () => {
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    vi.unstubAllGlobals();
  });

  const scopedServers = () => ({
    first: createSkillsServer({ guide: { "SKILL.md": GUIDE, "private.md": "private" } }),
    second: createSkillsServer({ guide: { "SKILL.md": GUIDE } }),
  });

  it("cancels a read during discovery without interrupting another caller's handshake", async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const server = createSkillsServer({ guide: { "SKILL.md": GUIDE } });
    const { client, methods } = fixture(async (request) => {
      if (request.headers.get("mcp-method") === "server/discover") {
        started.resolve();
        await resume.promise;
      }
      return server(request);
    });
    const controller = new AbortController();
    const read = client.readSkill("guide", undefined, controller.signal);
    await started.promise;
    const listing = client.listSkills();
    try {
      controller.abort();
      await expect(read).rejects.toBe(controller.signal.reason);
    } finally {
      resume.resolve();
    }
    await expect(listing).resolves.toEqual([{ name: "guide", description: "Guide" }]);
    expect(methods()).toBe("server/discover skills/list");
  });

  it("restarts the entire read on bearer refresh instead of mixing manifest and file scopes", async () => {
    const { first, second } = scopedServers();
    let token = "first";
    const { client, read } = fixture(
      async (request) => {
        if (request.headers.get("authorization") === "Bearer second") return second(request);
        if (request.headers.get("mcp-method") === "resources/read") {
          return new Response(null, { status: 401 });
        }
        return first(request);
      },
      {},
      {
        authorization: {
          principalType: "app",
          getToken: async () => ({ token }),
          evict: () => {
            token = "second";
          },
        },
      },
    );
    await client.listSkills();
    expect(await read("guide")).toBe(GUIDE);
  });

  it("pins one credential scope across discovery, manifest and file, then resolves it anew", async () => {
    let tenant = "first";
    const { first, second } = scopedServers();
    const scopes: (string | null)[] = [];
    const { read } = fixture(
      async (request) => {
        const scope = request.headers.get("x-tenant");
        scopes.push(scope);
        if (request.headers.get("mcp-method") === "skills/get") tenant = "second";
        return scope === "first" ? first(request) : second(request);
      },
      {},
      { headers: { "x-tenant": () => tenant } },
    );
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      sessionId: "shared",
      auth: { current: null, initiator: null },
      turn: { id: "turn", sequence: 1 },
    });
    await contextStorage.run(ctx, async () => {
      expect(await read("guide")).toContain("private.md");
      expect(scopes).toEqual(["first", "first", "first"]);
      expect(await read("guide")).toBe(GUIDE);
      expect(scopes.slice(3)).toEqual(["second", "second"]);
    });
  });

  it("lists skills, skips tools/list on a skills-only server, and caches until invalidated", async () => {
    const { client, methods } = fixture(CATALOG);

    await expect(client.getToolMetadata()).resolves.toEqual([]);
    const expected = [
      { name: "company-graph", description: "Query the company graph." },
      { name: "solo", description: LONG_DESCRIPTION },
    ];
    await expect(client.listSkills()).resolves.toEqual(expected);
    await expect(client.listSkills()).resolves.toEqual(expected);
    expect(methods()).toBe("server/discover skills/list");

    await client.invalidateToolMetadata();
    await expect(client.listSkills()).resolves.toEqual(expected);
    expect(methods()).toBe("server/discover skills/list skills/list");
  });

  describe("skill manifest cache", () => {
    const guide = [{ name: "guide", description: "Guide" }];
    const count = (requests: readonly RecordedRequest[], method: string) =>
      requests.filter((request) => request.method === method).length;

    it("coalesces listings per credential scope and bypasses the cache for approvals", async () => {
      const { requests } = fixture();
      let headers: Record<string, string> = {};
      const client = createClient(true, { forwardPrincipal: true, headers: () => headers });
      const scopes: [string, Record<string, string>, number][] = [
        ["alice", { Authorization: "Bearer first", "x-tenant": "one" }, 1],
        ["alice", { authorization: "Bearer first", "X-Tenant": "one" }, 1],
        ["bob", { authorization: "Bearer first", "X-Tenant": "one" }, 2],
        ["bob", { authorization: "Bearer second", "X-Tenant": "one" }, 3],
        ["bob", { authorization: "Bearer second", "X-Tenant": "two" }, 4],
      ];
      for (const [principalId, scopeHeaders, listings] of scopes) {
        headers = scopeHeaders;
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
            guide,
            guide,
          ]);
          await client.readSkill("guide", undefined, new AbortController().signal);
          expect(count(requests, "skills/list")).toBe(listings);
          if (listings !== 4) return;
          await withConnectionApproval("knowledge", current, () => client.listSkills());
          await client.listSkills();
        });
      }
      expect(
        ["skills/list", "resources/read", "skills/get"].map((m) => count(requests, m)),
      ).toEqual([5, 5, 0]);
    });

    it.each([false, true])(
      "lets a pending listing finish across a tool refresh (explicit invalidation: %s)",
      async (invalidate) => {
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const server = createSkillsServer({ guide: { "SKILL.md": GUIDE } });
        const { client, requests } = fixture(async (request) => {
          if (
            request.headers.get("mcp-method") === "skills/list" &&
            count(requests, "skills/list") === 1
          ) {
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
            expect(await client.listSkills()).toEqual(guide);
          }
        } finally {
          resume.resolve();
        }
        expect(await pending).toEqual([guide, guide]);
        await client.listSkills();
        expect(count(requests, "skills/list")).toBe(invalidate ? 2 : 1);
      },
    );

    it("retries coalesced 401 listings with a fresh token without caching the rejected scope", async () => {
      const server = createSkillsServer({ guide: { "SKILL.md": GUIDE } });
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
      expect(await Promise.all([client.listSkills(), client.listSkills()])).toEqual([guide, guide]);
      token = "expired";
      expect(await client.listSkills()).toEqual(guide);
      expect(bearers).toEqual(["Bearer expired", "Bearer fresh", "Bearer expired", "Bearer fresh"]);
    });

    it("keeps the catalog after bad paths, drops it on 403, and never caches contents", async () => {
      let allowed = true;
      const server = createSkillsServer({ guide: { "SKILL.md": GUIDE } });
      const { client, methods, read } = fixture(async (request) =>
        allowed ? server(request) : new Response(null, { status: 403 }),
      );
      await client.listSkills();
      await expect(read("guide", "../invalid")).rejects.toThrow("Invalid MCP skill name or path.");
      await expect(read("guide", "missing.md")).rejects.toThrow("Resource not listed");
      expect(await client.listSkills()).toEqual(guide);
      expect(await read("guide")).toBe(GUIDE);
      allowed = false;
      await expect(read("guide")).rejects.toThrow();
      await expect(client.listSkills()).rejects.toThrow();
      expect(methods()).toBe(
        "server/discover skills/list skills/get resources/read resources/read skills/list",
      );
    });

    it("reuses direct lookups until their TTL expires", async () => {
      const { methods, read } = fixture({
        guide: { "SKILL.md": GUIDE, reference: "Terms" },
      });
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        await read("guide");
        await read("guide", "reference");
        clock.mockReturnValue(now + 300_001);
        expect(await read("guide", "reference")).toBe("Terms");
      } finally {
        clock.mockRestore();
      }
      expect(methods()).toBe(
        "server/discover skills/get resources/read resources/read skills/get resources/read",
      );
    });

    it.each(["digest", "metadata"])("refreshes a stale listed %s once", async (field) => {
      const { client, methods, read } = fixture(undefined, {
        "skills/list": ({ skills }) => {
          if (field === "metadata") skills[0]!.frontmatter.description = "Stale";
          else if (Array.isArray(skills[0]!.resources))
            skills[0]!.resources[0]!.digest = `sha256:${"0".repeat(64)}`;
        },
      });
      await client.listSkills();
      expect(await read("guide")).toBe(GUIDE);
      expect(methods()).toBe(
        "server/discover skills/list resources/read skills/get resources/read",
      );
    });
  });

  it("reads listed files verbatim by literal path and denies unlisted paths without fetching them", async () => {
    const { read, uris } = fixture(CATALOG);
    const related = [
      "references/%2e%2e/note.md",
      "references/100% #1?.md",
      "references/café menu.md",
      "references/queries/top.sql",
      "references/schema.md",
    ];
    const graph = `${GRAPH_ENTRY}\n\nRelated files (text only; load with eve__skill using the same name and a path): ${JSON.stringify(related)}`;
    const reads: [string, string | undefined, string][] = [
      ["company-graph", undefined, graph],
      ["company-graph", "SKILL.md", graph],
      ["company-graph", "references/schema.md", "Nodes and edges.\n"],
      ["company-graph", "references/queries/top.sql", "SELECT id FROM nodes LIMIT 5;\n"],
      ["company-graph", "references/café menu.md", "Menu"],
      ["company-graph", "references/100% #1?.md", "literal"],
      ["company-graph", "references/%2e%2e/note.md", "encoded once"],
      ["solo", undefined, SOLO_ENTRY],
    ];
    for (const [name, path, expected] of reads) {
      await expect(read(name, path), `${name}:${path}`).resolves.toBe(expected);
    }
    for (const path of ["references/%2e%2e/secret.md", "references/unlisted.md", "references"]) {
      await expect(read("company-graph", path), path).rejects.toThrow(
        "Resource not listed by this skill.",
      );
    }
    expect(uris("resources/read")).toEqual([
      "skill://company-graph/SKILL.md",
      "skill://company-graph/SKILL.md",
      "skill://company-graph/references/schema.md",
      "skill://company-graph/references/queries/top.sql",
      "skill://company-graph/references/caf%C3%A9%20menu.md",
      "skill://company-graph/references/100%25%20%231%3F.md",
      "skill://company-graph/references/%252e%252e/note.md",
      "skill://solo/SKILL.md",
    ]);
  });

  it("denies traversal, unsafe paths, and invalid skill names before querying the server", async () => {
    const { client, requests, read } = fixture(CATALOG);
    await expect(client.listSkills()).resolves.toHaveLength(2);
    requests.length = 0;

    const badReads: readonly [string, string][] = [
      ["company-graph", "../solo/SKILL.md"],
      ["company-graph", "references/../SKILL.md"],
      ["company-graph", "./SKILL.md"],
      ["company-graph", "/SKILL.md"],
      ["company-graph", "references//schema.md"],
      ["company-graph", "references\\schema.md"],
      ["company-graph", "references/\u0000/secret.md"],
      ["company-graph", ""],
      ["../solo", "SKILL.md"],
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

  it("rejects resources whose content mutates after the manifest digest or is binary", async () => {
    let mutableReads = 0;
    const { read } = fixture({
      guide: {
        "SKILL.md": GUIDE,
        "assets/logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]),
        "references/mutable.md": () => {
          mutableReads += 1;
          return mutableReads === 1 ? "v1\n" : "v2\n";
        },
      },
    });

    await expect(read("guide", "references/mutable.md")).rejects.toThrow(
      "MCP skill resource changed; reload its manifest.",
    );
    expect(await read("guide")).toContain("Related files (text only;");
    await expect(read("guide", "assets/logo.png")).rejects.toThrow(
      "MCP skill resource is not UTF-8 text.",
    );
  });

  it.each([undefined, false])(
    "does not connect or expose skills when skills is %s",
    async (skills) => {
      const { requests } = fixture(CATALOG);
      const client = createClient(skills);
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
      definition: { description: "Ping", inputSchema: z.object({}), name: "ping" },
    });
    const { client, methods, read } = fixture(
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
    expect(methods()).toBe("server/discover");
  });

  it("isolates unsupported or malformed entries and accepts the 512-resource, 16 MiB boundary", async () => {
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
    const { client, read, uris } = fixture(undefined, {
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
    expect(await read("guide")).toContain(GUIDE);
    await expect(read("guide", "assets/0.bin")).rejects.toThrow("exceeds 512 KiB");
    expect(uris("resources/read")).toEqual(["skill://guide/SKILL.md"]);
  });

  it.each([
    ["skills", null],
    ["nextCursor", ""],
    ["nextCursor", 7],
    ["ttlMs", -1],
    ["resultType", "partial"],
    ["nextCursor", "again"],
  ])("rejects an invalid skills/list envelope: %s=%s", async (key, value) => {
    const { client, uris } = fixture(undefined, {
      "skills/list": (result) => Reflect.set(result, key, value),
    });
    await expect(client.listSkills()).rejects.toThrow();
    expect(uris("skills/list").length).toBeLessThanOrEqual(2);
  });

  it.each(["description", "name", "metadata", "extra", "missing"])(
    "rejects changed manifest frontmatter: %s",
    async (field) => {
      const { read, uris } = fixture(
        { guide: { "SKILL.md": GUIDE_WITH_METADATA } },
        {
          "skills/get": ({ skill }) => {
            if (field === "missing") Reflect.deleteProperty(skill.frontmatter, "metadata");
            else if (field === "metadata") {
              skill.frontmatter.metadata = { version: 2, labels: ["a", "b"] };
            } else skill.frontmatter[field] = "different";
          },
        },
      );
      await expect(read("guide")).rejects.toThrow(/frontmatter changed|name does not match/u);
      if (field === "name") expect(uris("resources/read")).toEqual([]);
    },
  );

  it("accepts base64 text including unknown file types and compares frontmatter independent of key order", async () => {
    const { read } = fixture(
      { guide: { "SKILL.md": GUIDE_WITH_METADATA, "query.custom": "SELECT 'café';" } },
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
    expect(await read("guide")).toContain(GUIDE_WITH_METADATA);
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
    const { read, uris } = fixture(
      { guide: { "SKILL.md": GUIDE, reference: "text" } },
      {
        "skills/get": ({ skill }) => {
          if (!Array.isArray(skill.resources)) throw new Error("Expected resources");
          const file = skill.resources.find(({ uri }) => uri.endsWith("/reference"))!;
          if (!label.startsWith("oversized")) file.size = bytes.length;
          if (label !== "digest mismatch") file.digest = skillDigest(bytes);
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
    expect(uris("resources/read")).toEqual(["skill://guide/reference"]);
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
          return { uri, size: Buffer.byteLength(text), digest: skillDigest(text) };
        },
      ),
    }));
    const discovery = createSkillsServer({ refunds: { "SKILL.md": entry } });
    const { client, read, uris } = fixture(async (request) => {
      const rpc = (await request.clone().json()) as RecordedRequest & { id: number };
      const uri = String(rpc.params?.uri);
      let result;
      if (rpc.method === "skills/list") result = { skills, ttlMs: 60_000 };
      else if (rpc.method === "skills/get") result = { skill: skills.find((s) => s.uri === uri) };
      else if (rpc.method === "resources/read")
        result = { contents: [{ uri, text: contents.get(uri) }] };
      else return discovery(request);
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
    expect(uris("skills/get")).toEqual([]);
  });

  it("paginates skills/list and rejects manifests referencing URIs outside the skill root", async () => {
    const server = createSkillsServer({
      alpha: { "SKILL.md": skillDoc("alpha", "First skill.") },
      beta: { "SKILL.md": skillDoc("beta", "Second skill.") },
    });
    const { client, methods, read } = fixture(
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
    expect(methods()).toBe("server/discover skills/list skills/list skills/get skills/get");
  });
});
