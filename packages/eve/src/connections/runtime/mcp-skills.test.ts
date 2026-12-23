import { createHash } from "node:crypto";
import { withConnectionApproval } from "#connections/runtime/approval-scope.js";
import { contextStorage, ContextContainer } from "#context/container.js";
import { AuthKey, SessionKey } from "#context/keys.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { type SkillFileSource, SkillReadError } from "#channel/skill-files.js";
import { createMcpSkillsFeature, type McpSkillSource } from "#channels/mcp/skills.js";
import {
  createMcpStreamableHttpServer,
  defineMcpTool,
} from "#channels/mcp/streamable-http-server.js";
import { resolveConnectionValue } from "#compiler/stack/connection-definition.js";
import { McpConnectionClient } from "#connections/runtime/mcp-client.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";

type Files = Readonly<Record<string, string | Uint8Array | (() => string)>>;

const SERVER_URL = "https://agent.example/eve/v1/mcp";
const encode = (content: string | Uint8Array) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;

const skillDoc = (name: string, description: string, body = "Body\n") =>
  `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}`;

function sha256(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function createSkillSource(skills: Readonly<Record<string, Files>>): McpSkillSource {
  const files: SkillFileSource = {
    async listFiles(skill) {
      return Object.entries(skills[skill] ?? {})
        .filter(([path]) => !path.endsWith("/"))
        .map(([path, content]) => ({
          path,
          size: typeof content === "function" ? 1 : encode(content).length,
        }))
        .sort((left, right) => (left.path < right.path ? -1 : 1));
    },
    async listDirectories(skill) {
      const directories = new Set<string>();
      for (const path of Object.keys(skills[skill] ?? {})) {
        const segments = path.split("/").filter(Boolean);
        const depth = path.endsWith("/") ? segments.length : segments.length - 1;
        for (let index = 1; index <= depth; index += 1) {
          directories.add(segments.slice(0, index).join("/"));
        }
      }
      return [...directories].sort();
    },
    async readFile(skill, path) {
      const content = skills[skill]?.[path];
      if (content === undefined) {
        throw new SkillReadError("unknown-file", `Skill "${skill}" has no file "${path}".`);
      }
      return encode(typeof content === "function" ? content() : content);
    },
  };
  return {
    files,
    skills: Object.keys(skills).map((name) => ({ name, description: "Catalog description." })),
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
    features: [createMcpSkillsFeature(createSkillSource(skills))],
    name: "eve-skills-client-test",
    version: "0.0.0",
  });
}

function skillsConnection(skills?: boolean, header?: () => string | Promise<string>) {
  const authored = defineMcpClientConnection({
    description: "Skills MCP fixture",
    ...(header && { forwardPrincipal: true, headers: { Authorization: header } }),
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
  return resolved.definition;
}

function createClient(
  skills?: boolean,
  header?: () => string | Promise<string>,
): McpConnectionClient {
  return new McpConnectionClient(skillsConnection(skills, header));
}

describe("McpConnectionClient SEP-2640 skills", () => {
  const clients: McpConnectionClient[] = [];
  const track = (client: McpConnectionClient) => {
    clients.push(client);
    return client;
  };

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()!.close();
    }
    vi.unstubAllGlobals();
  });

  it("lists skills, skips tools/list on a skills-only server, and caches until invalidated", async () => {
    const { requests } = installInMemoryMcpServer(
      createSkillsServer({
        "company-graph": {
          "SKILL.md": skillDoc("company-graph", "Query the company graph."),
          "references/schema.md": "Graph schema\n",
        },
        solo: {
          "SKILL.md": skillDoc("solo", "Standalone instructions."),
        },
      }),
    );
    const client = track(createClient(true));

    await expect(client.getToolMetadata()).resolves.toEqual([]);
    await expect(client.listSkills()).resolves.toEqual([
      { name: "company-graph", description: "Query the company graph." },
      { name: "solo", description: "Standalone instructions." },
    ]);
    await expect(client.listSkills()).resolves.toEqual([
      { name: "company-graph", description: "Query the company graph." },
      { name: "solo", description: "Standalone instructions." },
    ]);

    expect(requests.map((request) => request.method)).toEqual(["server/discover", "skills/list"]);

    await client.invalidateToolMetadata();
    await expect(client.listSkills()).resolves.toHaveLength(2);
    expect(requests.filter((request) => request.method === "skills/list")).toHaveLength(2);
  });

  it("coalesces discovery and reuses manifests only within a caller and credential scope", async () => {
    const { requests } = installInMemoryMcpServer(
      createSkillsServer({
        guide: {
          "SKILL.md": skillDoc("guide", "Guide"),
          "references/terms.md": "Terms",
        },
      }),
    );
    let credential = "Bearer first";
    const client = track(createClient(true, () => credential));
    const readAs = (principalId: string) => {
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
      return contextStorage.run(ctx, async () => {
        await Promise.all([client.listSkills(), client.listSkills()]);
        return await client.readSkill("guide", "references/terms.md", new AbortController().signal);
      });
    };
    expect(await readAs("alice")).toBe("Terms");
    expect(await readAs("alice")).toBe("Terms");
    expect(await readAs("bob")).toBe("Terms");
    credential = "Bearer second";
    expect(await readAs("bob")).toBe("Terms");
    const methods = requests.map((request) => request.method);
    expect(methods.filter((method) => method === "skills/list")).toHaveLength(3);
    expect(methods.filter((method) => method === "resources/read")).toHaveLength(4);
    expect(methods).not.toContain("skills/get");
  });

  it("uses HTTP header semantics and keeps approved reads outside the ordinary catalog", async () => {
    const { requests } = installInMemoryMcpServer(
      createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide") } }),
    );
    let reversed = false;
    const client = track(
      new McpConnectionClient({
        ...skillsConnection(true),
        headers: (): Record<string, string> =>
          reversed
            ? { "X-Tenant": "one", Authorization: "Bearer stable" }
            : { authorization: "Bearer stable", "x-tenant": "one" },
      }),
    );
    const user = {
      attributes: {},
      principalType: "user" as const,
      principalId: "alice",
      authenticator: "jwt-hmac",
    };
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: user, initiator: user },
      sessionId: "shared",
      turn: { id: "one", sequence: 1 },
    });
    await contextStorage.run(ctx, async () => {
      await client.listSkills();
      reversed = true;
      await client.listSkills();
      await withConnectionApproval("knowledge", user, async () => {
        await client.getToolMetadata({ refresh: true });
        await client.listSkills();
      });
      await client.listSkills();
    });
    expect(requests.filter((r) => r.method === "skills/list")).toHaveLength(2);
  });

  it("still caches small manifests after a large skill exceeds the byte budget", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`references/${"a".repeat(850)}-${i}.md`, "text"]),
    );
    const { requests } = installInMemoryMcpServer(
      createSkillsServer({
        big: { "SKILL.md": skillDoc("big", "Big skill"), ...files },
        small: { "SKILL.md": skillDoc("small", "Small skill") },
      }),
    );
    const client = track(createClient(true));
    await client.listSkills();
    await expect(
      client.readSkill("small", undefined, new AbortController().signal),
    ).resolves.toContain("Small skill");
    expect(requests.map((r) => r.method)).toEqual([
      "server/discover",
      "skills/list",
      "resources/read",
    ]);
  });

  it("keeps skill discovery in flight when refreshing tools with unchanged credentials", async () => {
    installInMemoryMcpServer(
      createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide") } }),
    );
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pause = false;
    const client = track(
      createClient(true, async () => {
        if (pause) {
          pause = false;
          started.resolve();
          await resume.promise;
        }
        return "Bearer stable";
      }),
    );
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "shared",
      turn: { id: "turn", sequence: 1 },
    });
    await contextStorage.run(ctx, async () => {
      await client.connect();
      pause = true;
      const listing = client.listSkills();
      await started.promise;
      const tools = client.getToolMetadata({ refresh: true });
      resume.resolve();
      await expect(Promise.all([listing, tools])).resolves.toEqual([
        [{ name: "guide", description: "Guide" }],
        [],
      ]);
    });
  });

  it("isolates invalid reads from parallel discovery and preserves the listing on an unlisted path", async () => {
    const handler = createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide") } });
    const client = track(createClient(true));
    const signal = new AbortController().signal;
    let readError: unknown;
    const { requests } = installInMemoryMcpServer(async (request) => {
      if (requests.at(-1)?.method === "skills/list") {
        readError = await client
          .readSkill("guide", "../invalid", signal)
          .catch((error: unknown) => error);
      }
      return handler(request);
    });
    const entries = [{ name: "guide", description: "Guide" }];
    await expect(Promise.all([client.listSkills(), client.listSkills()])).resolves.toEqual([
      entries,
      entries,
    ]);
    expect(readError).toMatchObject({ message: "Invalid MCP skill name or path." });
    await expect(client.readSkill("guide", "missing.md", signal)).rejects.toThrow(
      "Resource not listed by this skill.",
    );
    await expect(client.listSkills()).resolves.toEqual(entries);
    expect(requests.filter((request) => request.method === "skills/list")).toHaveLength(1);
  });

  it("lets both discovery callers recover from a 401 without caching the result under the rejected bearer", async () => {
    const handler = createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide") } });
    const bearers: (string | null)[] = [];
    const { requests } = installInMemoryMcpServer(async (request) => {
      if (requests.at(-1)?.method === "skills/list") {
        const bearer = request.headers.get("authorization");
        bearers.push(bearer);
        if (bearer !== "Bearer fresh") return new Response(null, { status: 401 });
      }
      return handler(request);
    });
    let token = "expired";
    const client = track(
      new McpConnectionClient({
        ...skillsConnection(true),
        authorization: {
          principalType: "app",
          getToken: async () => ({ token }),
          evict: () => {
            token = "fresh";
          },
        },
      }),
    );
    const entries = [{ name: "guide", description: "Guide" }];
    await expect(Promise.all([client.listSkills(), client.listSkills()])).resolves.toEqual([
      entries,
      entries,
    ]);
    expect(bearers[0]).toBe("Bearer expired");
    expect(bearers).toContain("Bearer fresh");
    bearers.length = 0;
    token = "expired";
    await expect(client.listSkills()).resolves.toEqual(entries);
    expect(bearers).toEqual(["Bearer expired", "Bearer fresh"]);
  });

  it("does not append privileged reference names after a resource read refreshes the bearer", async () => {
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
    const client = track(
      new McpConnectionClient({
        ...skillsConnection(true),
        authorization: {
          principalType: "app",
          getToken: async () => ({ token }),
          evict: () => {
            token = "second";
          },
        },
      }),
    );
    await client.listSkills();
    expect(await client.readSkill("guide", undefined, new AbortController().signal)).toBe(entry);
  });

  it("does not hand a shared listing to a waiter after invalidation", async () => {
    const handler = createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide") } });
    const client = track(createClient(true));
    const { requests } = installInMemoryMcpServer(async (request) => {
      if (requests.at(-1)?.method === "skills/list") await client.invalidateToolMetadata();
      return handler(request);
    });
    const [first, waiter] = await Promise.allSettled([client.listSkills(), client.listSkills()]);
    expect(first.status).toBe("fulfilled");
    expect(waiter).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: expect.stringContaining("credentials changed") }),
    });
    await client.listSkills();
    expect(requests.filter((request) => request.method === "skills/list")).toHaveLength(2);
  });

  it("never serves cached content after access is revoked and drops the listing on denial", async () => {
    let allowed = true;
    const handler = createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide") } });
    const { requests } = installInMemoryMcpServer(async (request) =>
      allowed ? handler(request) : new Response(null, { status: 403 }),
    );
    const client = track(createClient(true));
    const signal = new AbortController().signal;
    await client.listSkills();
    await client.readSkill("guide", undefined, signal);
    allowed = false;
    await expect(client.readSkill("guide", undefined, signal)).rejects.toThrow();
    await expect(client.listSkills()).rejects.toThrow();
    expect(requests.map((request) => request.method)).toEqual([
      "server/discover",
      "skills/list",
      "resources/read",
      "resources/read",
      "skills/list",
    ]);
  });

  it("reuses a direct lookup for references until its private TTL expires", async () => {
    const { requests } = installInMemoryMcpServer(
      createSkillsServer({
        guide: {
          "SKILL.md": skillDoc("guide", "Guide"),
          "references/terms.md": "Terms",
        },
      }),
    );
    const client = track(createClient(true));
    const signal = new AbortController().signal;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      await client.readSkill("guide", undefined, signal);
      await client.readSkill("guide", "references/terms.md", signal);
      clock.mockReturnValue(Date.now() + 300_001);
      await client.readSkill("guide", "references/terms.md", signal);
      expect(requests.map((request) => request.method)).toEqual([
        "server/discover",
        "skills/get",
        "resources/read",
        "resources/read",
        "skills/get",
        "resources/read",
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it("refreshes a stale listing once and still checks the new digest", async () => {
    const server = (body: string) =>
      createSkillsServer({ guide: { "SKILL.md": skillDoc("guide", "Guide", body) } });
    let current = server("Original");
    const { requests } = installInMemoryMcpServer((request) => current(request));
    const client = track(createClient(true));
    const signal = new AbortController().signal;
    await client.listSkills();
    current = server("Updated");
    expect(await client.readSkill("guide", undefined, signal)).toBe(
      skillDoc("guide", "Guide", "Updated"),
    );
    expect(requests.map((request) => request.method)).toEqual([
      "server/discover",
      "skills/list",
      "resources/read",
      "skills/get",
      "resources/read",
    ]);
  });

  it("reads SKILL.md with related files and reads nested resource paths verbatim", async () => {
    const graphEntry = skillDoc("company-graph", "Query the company graph.", "Use schema.md.\n");
    const soloEntry = skillDoc("solo", "Standalone instructions.", "Only entry file.\n");
    installInMemoryMcpServer(
      createSkillsServer({
        "company-graph": {
          "SKILL.md": graphEntry,
          "references/queries/top.sql": "SELECT id FROM nodes LIMIT 5;\n",
          "references/schema.md": "Nodes and edges.\n",
          "references/café menu.md": "Menu",
        },
        solo: {
          "SKILL.md": soloEntry,
        },
      }),
    );
    const client = track(createClient(true));
    const signal = new AbortController().signal;

    const expectedWithRelated = `${graphEntry}\n\nRelated files (load with eve__skill using the same name and a path): ${JSON.stringify(["references/café menu.md", "references/queries/top.sql", "references/schema.md"])}`;
    await expect(client.readSkill("company-graph", undefined, signal)).resolves.toBe(
      expectedWithRelated,
    );
    await expect(client.readSkill("company-graph", "SKILL.md", signal)).resolves.toBe(
      expectedWithRelated,
    );
    await expect(client.readSkill("company-graph", "references/schema.md", signal)).resolves.toBe(
      "Nodes and edges.\n",
    );
    await expect(
      client.readSkill("company-graph", "references/queries/top.sql", signal),
    ).resolves.toBe("SELECT id FROM nodes LIMIT 5;\n");
    await expect(
      client.readSkill("company-graph", "references/café menu.md", signal),
    ).resolves.toBe("Menu");
    await expect(client.readSkill("solo", undefined, signal)).resolves.toBe(soloEntry);
  });

  it("round-trips encoded punctuation and treats paths as literal names", async () => {
    const description = "🔎".repeat(1024);
    const entry = skillDoc("guide", description);
    const path = "references/100% #1?.md";
    const { requests } = installInMemoryMcpServer(
      createSkillsServer({
        guide: {
          "SKILL.md": entry,
          [path]: "literal",
          "references/%2e%2e/note.md": "encoded once",
        },
      }),
    );
    const client = track(createClient(true));
    const signal = new AbortController().signal;
    expect(await client.listSkills()).toEqual([{ name: "guide", description }]);
    expect(await client.readSkill("guide", undefined, signal)).toContain(entry);
    await expect(client.readSkill("guide", path, signal)).resolves.toBe("literal");
    await expect(client.readSkill("guide", "references/%2e%2e/note.md", signal)).resolves.toBe(
      "encoded once",
    );
    await expect(client.readSkill("guide", "references/%2e%2e/secret.md", signal)).rejects.toThrow(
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
    const { requests } = installInMemoryMcpServer(
      createSkillsServer({
        "company-graph": {
          "SKILL.md": skillDoc("company-graph", "Query the company graph."),
          "references/schema.md": "Nodes and edges.\n",
        },
        "secret-skill": {
          "SKILL.md": skillDoc("secret-skill", "Should not be reachable by traversal."),
        },
      }),
    );
    const client = track(createClient(true));
    const signal = new AbortController().signal;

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
    ];

    for (const [name, path] of badReads) {
      await expect(client.readSkill(name, path, signal), `${name}:${path}`).rejects.toThrow(
        "Invalid MCP skill name or path.",
      );
    }

    expect(requests).toEqual([]);
  });

  it("denies unlisted paths without issuing resources/read", async () => {
    const { requests } = installInMemoryMcpServer(
      createSkillsServer({
        "company-graph": {
          "SKILL.md": skillDoc("company-graph", "Query the company graph."),
          "references/schema.md": "Nodes and edges.\n",
        },
      }),
    );
    const client = track(createClient(true));
    const signal = new AbortController().signal;

    await expect(
      client.readSkill("company-graph", "references/unlisted.md", signal),
    ).rejects.toThrow("Resource not listed by this skill.");
    await expect(client.readSkill("company-graph", "references", signal)).rejects.toThrow(
      "Resource not listed by this skill.",
    );

    expect(requests.map((request) => request.method)).toEqual([
      "server/discover",
      "skills/get",
      "skills/get",
    ]);
  });

  it("rejects resources whose content mutates after the manifest digest or is binary", async () => {
    let mutableReads = 0;
    installInMemoryMcpServer(
      createSkillsServer({
        "company-graph": {
          "SKILL.md": skillDoc("company-graph", "Query the company graph."),
          "assets/logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]),
          "references/mutable.md": () => {
            mutableReads += 1;
            return mutableReads === 1 ? "v1\n" : "v2\n";
          },
        },
      }),
    );
    const client = track(createClient(true));
    const signal = new AbortController().signal;

    await expect(
      client.readSkill("company-graph", "references/mutable.md", signal),
    ).rejects.toThrow("MCP skill resource changed; reload its manifest.");
    await expect(client.readSkill("company-graph", "assets/logo.png", signal)).rejects.toThrow(
      "Expected one matching MCP text resource.",
    );
  });

  it.each([undefined, false])(
    "does not connect or expose skills when skills is %s",
    async (skillsOption) => {
      const { requests } = installInMemoryMcpServer(
        createSkillsServer({
          "company-graph": {
            "SKILL.md": skillDoc("company-graph", "Query the company graph."),
          },
        }),
      );
      const client = track(createClient(skillsOption));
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
    const { requests } = installInMemoryMcpServer(
      createMcpStreamableHttpServer({
        authenticate: async () => null,
        name: "tools-only-server",
        tools: [pingTool],
        version: "0.0.0",
      }),
    );
    const client = track(createClient(true));
    const signal = new AbortController().signal;

    await expect(client.listSkills()).resolves.toEqual([]);
    await expect(client.readSkill("company-graph", undefined, signal)).rejects.toThrow(
      "Invalid MCP skill name or path.",
    );
    expect(requests.map((request) => request.method)).toEqual(["server/discover"]);
  });

  it("paginates skills/list and rejects manifests referencing URIs outside the skill root", async () => {
    const alphaEntry = skillDoc("alpha", "First skill.");
    const betaEntry = skillDoc("beta", "Second skill.");
    const { requests } = installInMemoryMcpServer(async (request) => {
      const body = (await request.json()) as {
        id: number;
        method: string;
        params?: { cursor?: string; uri?: string };
      };
      let result: Record<string, unknown>;
      switch (body.method) {
        case "server/discover":
          result = {
            capabilities: {
              extensions: { "io.modelcontextprotocol/skills": {} },
              resources: {},
            },
            supportedVersions: ["2026-07-28"],
          };
          break;
        case "skills/list":
          result =
            body.params?.cursor === undefined
              ? {
                  nextCursor: "page-2",
                  skills: [
                    {
                      frontmatter: { description: "First skill.", name: "alpha" },
                      resources: [
                        {
                          digest: sha256(alphaEntry),
                          size: Buffer.byteLength(alphaEntry),
                          uri: "skill://alpha/SKILL.md",
                        },
                      ],
                      uri: "skill://alpha/SKILL.md",
                    },
                  ],
                  ttlMs: 60_000,
                }
              : {
                  skills: [
                    {
                      frontmatter: { description: "Second skill.", name: "beta" },
                      resources: [
                        {
                          digest: sha256(betaEntry),
                          size: Buffer.byteLength(betaEntry),
                          uri: "skill://beta/SKILL.md",
                        },
                      ],
                      uri: "skill://beta/SKILL.md",
                    },
                  ],
                  ttlMs: 60_000,
                };
          break;
        case "skills/get": {
          const isAlpha = body.params?.uri === "skill://alpha/SKILL.md";
          const entry = isAlpha ? alphaEntry : betaEntry;
          const entryUri = isAlpha ? "skill://alpha/SKILL.md" : "skill://beta/SKILL.md";
          result = {
            skill: {
              frontmatter: {
                description: isAlpha ? "First skill." : "Second skill.",
                name: isAlpha ? "alpha" : "beta",
              },
              resources: [
                {
                  digest: sha256(entry),
                  size: Buffer.byteLength(entry),
                  uri: entryUri,
                },
                {
                  digest: sha256("secret\n"),
                  size: 7,
                  uri: isAlpha ? "skill://other/secret.md" : "skill://beta/../other/secret.md",
                },
              ],
              uri: entryUri,
            },
          };
          break;
        }
        default:
          throw new Error(`Unexpected MCP method: ${body.method}`);
      }
      return Response.json({
        id: body.id,
        jsonrpc: "2.0",
        result: { ...result, resultType: "complete" },
      });
    });

    const client = track(createClient(true));
    const signal = new AbortController().signal;

    await expect(client.listSkills()).resolves.toEqual([
      { name: "alpha", description: "First skill." },
      { name: "beta", description: "Second skill." },
    ]);
    await client.invalidateToolMetadata();
    await expect(client.readSkill("alpha", "SKILL.md", signal)).rejects.toThrow(
      "Invalid MCP skill resource manifest.",
    );
    await expect(client.readSkill("beta", "SKILL.md", signal)).rejects.toThrow(
      "Invalid MCP skill resource manifest.",
    );
    expect(requests.map((request) => request.method)).toEqual([
      "server/discover",
      "skills/list",
      "skills/list",
      "skills/get",
      "skills/get",
    ]);
  });
});
