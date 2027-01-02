import { afterEach, describe, expect, it, vi } from "vitest";

import { contextStorage, ContextContainer } from "#context/container.js";
import { AuthKey, SessionKey, type SessionAuthContext } from "#context/keys.js";
import type { SessionContext } from "#context/session-context.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import { OpenApiConnectionClient } from "#connections/runtime/openapi-client.js";
import type { JsonObject } from "#shared/json.js";
import { defineJsonSchema } from "#tools/schema.js";
import { renderToolSignature } from "#tools/signature.js";

vi.mock("#execution/public-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/public-destination.js")>()),
  requestPublicDestination: vi.fn((url, _policy, init) =>
    globalThis.fetch(url, {
      body: init.body,
      headers: init.headers,
      method: init.method,
      redirect: init.redirect,
      signal: init.signal,
    }),
  ),
}));

const EXECUTE_OPTIONS = { callId: "call-1" } as const;

const SPEC: Record<string, unknown> = {
  openapi: "3.0.3",
  info: { title: "Test API", version: "1.0.0" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/v1/projects/{id}": {
      get: {
        operationId: "getProject",
        summary: "Read a project",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "teamId", in: "query", schema: { type: "string" } },
        ],
        responses: { "200": { description: "ok" } },
      },
    },
    "/v1/projects": {
      post: {
        operationId: "createProject",
        summary: "Create a project",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/NewProject" },
            },
          },
        },
        responses: { "201": { description: "created" } },
      },
    },
    "/v1/health": {
      get: {
        summary: "Health check",
        responses: { "200": { description: "ok" } },
      },
    },
  },
  components: {
    schemas: {
      NewProject: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },
  },
};

const SWAGGER_SPEC: Record<string, unknown> = {
  swagger: "2.0",
  info: { title: "Swagger API", version: "1.0.0" },
  host: "api.example.com",
  basePath: "/v1",
  schemes: ["https"],
  paths: {
    "/items/{id}": {
      get: {
        operationId: "getItem",
        summary: "Read an item",
        parameters: [
          { name: "id", in: "path", required: true, type: "string" },
          { name: "includeDetails", in: "query", type: "boolean" },
          { name: "tags", in: "query", type: "array", items: { type: "string" } },
        ],
        responses: { "200": { description: "ok" } },
      },
    },
    "/items": {
      post: {
        operationId: "createSwaggerItem",
        parameters: [
          {
            name: "item",
            in: "body",
            required: true,
            schema: { $ref: "#/definitions/NewItem" },
          },
        ],
        responses: { "201": { description: "created" } },
      },
    },
  },
  definitions: {
    NewItem: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
};

function makeConnection(
  overrides: Partial<ResolvedConnectionDefinition> = {},
): ResolvedConnectionDefinition {
  return {
    connectionName: "test",
    description: "test connection",
    logicalPath: "connections/test.ts",
    protocol: "openapi",
    sourceId: "connections/test",
    sourceKind: "module",
    spec: SPEC,
    url: "https://api.example.com",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function inputContract(spec: Record<string, unknown>, toolName: string) {
  const client = new OpenApiConnectionClient(
    makeConnection({ spec, url: "https://api.example.com" }),
  );
  const tool = (await client.getToolMetadata()).find((m) => m.name === toolName)!;
  const schema = defineJsonSchema(tool.inputSchema as JsonObject)["~standard"];
  return {
    inputSchema: tool.inputSchema,
    issues: async (input: unknown) => (await schema.validate(input)).issues,
  };
}

describe("OpenApiConnectionClient", () => {
  it("maps operations to tools keyed on operationId", async () => {
    const client = new OpenApiConnectionClient(makeConnection());
    const metadata = await client.getToolMetadata();
    const names = metadata.map((m) => m.name).sort();

    expect(names).toContain("getProject");
    expect(names).toContain("createProject");
    expect(names).toContain("get_v1_health");
  });

  it("builds an input schema from path and query parameters", async () => {
    const client = new OpenApiConnectionClient(makeConnection());
    const metadata = await client.getToolMetadata();
    const getProject = metadata.find((m) => m.name === "getProject");

    expect(getProject?.inputSchema).toMatchObject({
      type: "object",
      properties: { id: { type: "string" }, teamId: { type: "string" } },
      required: ["id"],
    });
  });

  it("hides provided arguments from schemas and adds them to requests", async () => {
    const fetchMock = vi.fn(
      async (_url: URL, _init: RequestInit) =>
        new Response(JSON.stringify({ id: "prj_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const resolver = vi.fn(({ callId }) => callId);
    const client = new OpenApiConnectionClient(
      makeConnection({
        toolCall: { providedArguments: { teamId: resolver } },
      }),
    );
    const ctx = new ContextContainer();
    ctx.set(AuthKey, null);
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "session-1",
      turn: { id: "turn-1", sequence: 0 },
    });

    const metadata = await client.getToolMetadata();
    expect(metadata.find((item) => item.name === "getProject")?.inputSchema).toMatchObject({
      properties: { id: { type: "string" } },
      required: ["id"],
    });
    expect(
      metadata.find((item) => item.name === "getProject")?.inputSchema.properties,
    ).not.toHaveProperty("teamId");

    await contextStorage.run(ctx, () =>
      client.executeTool(
        "getProject",
        {
          id: "prj_1",
          teamId: "team_from_model",
        },
        { callId: "call-1" },
      ),
    );

    const [calledUrl] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toBe("https://api.example.com/v1/projects/prj_1?teamId=call-1");
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ callId: "call-1" }));
  });

  describe("output schema", () => {
    const PET = {
      type: "object",
      properties: { id: { type: "integer" }, name: { type: "string" } },
      required: ["id", "name"],
    };
    const PET_REF = { $ref: "#/components/schemas/Pet" };
    const ERROR = { type: "object", properties: { message: { type: "string" } } };
    const json = (schema: unknown) => ({ content: { "application/json": { schema } } });

    async function petsTool(
      responses: Record<string, unknown>,
      options?: {
        readonly documentProduces?: readonly string[];
        readonly operationProduces?: readonly string[];
      },
    ) {
      const client = new OpenApiConnectionClient(
        makeConnection({
          spec: {
            ...(options?.documentProduces !== undefined && { produces: options.documentProduces }),
            paths: {
              "/pets": {
                get: {
                  operationId: "listPets",
                  ...(options?.operationProduces !== undefined && {
                    produces: options.operationProduces,
                  }),
                  responses,
                },
              },
            },
            components: { responses: { Pet: json(PET_REF) }, schemas: { Pet: PET } },
          },
        }),
      );
      return (await client.getToolMetadata())[0]!;
    }

    it("types the result's body from the success response, keeping its $ref targets", async () => {
      const tool = await petsTool({
        "200": json({ type: "array", items: PET_REF }),
        "404": json(ERROR),
      });

      expect(tool.outputSchema).toEqual({
        type: "object",
        properties: {
          status: { type: "integer" },
          statusText: { type: "string" },
          body: { type: "array", items: { $ref: "#/$defs/Pet" } },
          location: { type: "string" },
        },
        required: ["status", "statusText", "body"],
        $defs: { Pet: PET },
      });
      expect(tool.inputSchema).not.toHaveProperty("$defs");
      expect(renderToolSignature(tool)).toBe(
        "listPets(input: Record<string, unknown>): Promise<{ status: number; statusText: string; body: { id: number; name: string }[]; location?: string }>",
      );
    });

    it.each([
      ["a Swagger 2.0 response", { "200": { schema: PET_REF } }, undefined],
      [
        "a Swagger 2.0 operation overriding non-JSON document produces with JSON",
        { "200": { schema: PET_REF } },
        {
          documentProduces: ["application/xml"],
          operationProduces: ["Application/JSON; charset=utf-8"],
        },
      ],
      [
        "a parameterized JSON content key",
        { "200": { content: { "Application/JSON; charset=utf-8": { schema: PET_REF } } } },
        undefined,
      ],
      ["a shared response", { "201": { $ref: "#/components/responses/Pet" } }, undefined],
      ["the first 2xx response to declare one", { "202": {}, "203": json(PET_REF) }, undefined],
      ["the default response when there is no 2xx response", { default: json(PET_REF) }, undefined],
    ])("reads the body's schema from %s", async (_name, responses, options) => {
      expect((await petsTool(responses, options)).outputSchema).toMatchObject({
        properties: { body: { $ref: "#/$defs/Pet" } },
      });
    });

    it.each([
      ["no body", { "204": { description: "deleted" } }, undefined],
      [
        "a body that isn't JSON",
        { "200": { content: { "text/csv": { schema: PET } } } },
        undefined,
      ],
      [
        "a Swagger 2.0 operation producing only XML",
        { "200": { schema: PET_REF } },
        { operationProduces: ["application/xml"] },
      ],
      [
        "a Swagger 2.0 document producing only XML",
        { "200": { schema: PET_REF } },
        { documentProduces: ["application/xml"] },
      ],
      [
        "a bodiless 2xx alongside a default error response",
        { "200": {}, default: json(ERROR) },
        undefined,
      ],
      ["an unserializable response schema", { "200": json({ const: Number.NaN }) }, undefined],
    ])("declares none when the responses describe %s", async (_name, responses, options) => {
      const tool = await petsTool(responses, options);
      expect(tool.name).toBe("listPets");
      expect(tool).not.toHaveProperty("outputSchema");
    });
    it("parses case-varied Application/JSON response headers as JSON", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify([{ id: 1, name: "Milo" }]), {
              status: 200,
              headers: { "content-type": "Application/JSON; charset=utf-8" },
            }),
        ),
      );
      const client = new OpenApiConnectionClient(
        makeConnection({
          spec: {
            paths: {
              "/pets": {
                get: {
                  operationId: "listPets",
                  responses: {
                    "200": {
                      content: {
                        "Application/JSON; charset=utf-8": {
                          schema: { type: "array", items: PET },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      );
      const result = await client.executeTool("listPets", {}, EXECUTE_OPTIONS);
      expect(result).toMatchObject({ status: 200, body: [{ id: 1, name: "Milo" }] });
    });
  });

  it("builds input schemas from Swagger 2.0 top-level parameters", async () => {
    const client = new OpenApiConnectionClient(makeConnection({ spec: SWAGGER_SPEC, url: "" }));
    const metadata = await client.getToolMetadata();
    const getItem = metadata.find((m) => m.name === "getItem");

    expect(getItem?.inputSchema).toMatchObject({
      type: "object",
      properties: {
        id: { type: "string" },
        includeDetails: { type: "boolean" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["id"],
    });
  });

  it.each([
    ["an OpenAPI 3 request body", SPEC, "createProject"],
    ["a Swagger 2.0 body parameter", SWAGGER_SPEC, "createSwaggerItem"],
  ])("resolves %s $ref under the body property", async (_, spec, toolName) => {
    const { inputSchema, issues } = await inputContract(spec, toolName);

    expect(renderToolSignature({ name: toolName, inputSchema })).toBe(
      `${toolName}(input: { body: { name: string } }): Promise<unknown>`,
    );
    expect(await issues({ body: { name: "eve" } })).toBeUndefined();
    expect(await issues({ body: {} })).toBeDefined();
    expect(await issues({})).toBeDefined();
  });

  it("down-converts OpenAPI 3.0 nullable to draft 2020-12", async () => {
    const nullableSpec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "Nullable API", version: "1.0.0" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      name: { type: "string", nullable: true },
                      tags: { type: ["string"], nullable: true },
                      status: { enum: ["a", "b"], nullable: true },
                      note: { nullable: true },
                    },
                  },
                },
              },
            },
            responses: { "201": { description: "created" } },
          },
        },
      },
    };
    const client = new OpenApiConnectionClient(makeConnection({ spec: nullableSpec }));
    const metadata = await client.getToolMetadata();
    const createItem = metadata.find((m) => m.name === "createItem");

    expect(createItem?.inputSchema).toMatchObject({
      properties: {
        body: {
          properties: {
            name: { type: ["string", "null"] },
            tags: { type: ["string", "null"] },
            status: { enum: ["a", "b", null] },
          },
        },
      },
    });
    expect(JSON.stringify(createItem?.inputSchema)).not.toContain("nullable");
  });

  it("substitutes path params, appends query, and attaches auth on execute", async () => {
    const fetchMock = vi.fn(
      async (_url: URL, _init: RequestInit) =>
        new Response(JSON.stringify({ id: "prj_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        authorization: {
          getToken: async () => ({ token: "secret" }),
          principalType: "app",
        },
      }),
    );

    const result = await client.executeTool(
      "getProject",
      { id: "prj_1", teamId: "team_9" },
      EXECUTE_OPTIONS,
    );

    expect(result).toEqual({ status: 200, statusText: expect.any(String), body: { id: "prj_1" } });

    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(calledUrl.toString()).toBe("https://api.example.com/v1/projects/prj_1?teamId=team_9");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
  });

  it.each([".", ".."])(
    "rejects dot segments in path parameter %j before sending a request",
    async (id) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const client = new OpenApiConnectionClient(makeConnection());

      await expect(client.executeTool("getProject", { id }, EXECUTE_OPTIONS)).rejects.toThrow(
        'Path parameter "id" for tool "getProject" in connection "test" must not be "." or "..".',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("validates resolved application-provided path parameters", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = new OpenApiConnectionClient(
      makeConnection({ toolCall: { providedArguments: { id: Promise.resolve("..") } } }),
    );

    await expect(
      client.executeTool("getProject", { id: "prj_1" }, EXECUTE_OPTIONS),
    ).rejects.toThrow('Path parameter "id"');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["release.v1/café 100%", "release.v1%2Fcaf%C3%A9%20100%25"],
    ["folder/../item", "folder%2F..%2Fitem"],
    ["folder/./item", "folder%2F.%2Fitem"],
  ])("preserves application-provided path value %j and its encoding", async (id, encodedId) => {
    const fetchMock = vi.fn(async (_url: URL) => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new OpenApiConnectionClient(
      makeConnection({
        toolCall: { providedArguments: { id } },
      }),
    );

    await client.executeTool("getProject", { id: "..", teamId: ".." }, EXECUTE_OPTIONS);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [calledUrl] = fetchMock.mock.calls[0]!;
    expect(calledUrl.toString()).toBe(`https://api.example.com/v1/projects/${encodedId}?teamId=..`);
  });

  it("resolves auth and headers from the active caller", async () => {
    const fetchMock = vi.fn(
      async (_url: URL, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const current: SessionAuthContext = {
      attributes: { tenant: "acme" },
      authenticator: "oidc",
      principalId: "alice",
      principalType: "user",
    };
    const ctx = new ContextContainer();
    ctx.set(AuthKey, current);
    ctx.set(SessionKey, {
      auth: { current, initiator: current },
      sessionId: "session-1",
      turn: { id: "turn-1", sequence: 0 },
    });
    const client = new OpenApiConnectionClient(
      makeConnection({
        authorization: (callbackContext: SessionContext) => ({
          getToken: async () => ({
            token: `token-for-${callbackContext.session.auth.current?.principalId}`,
          }),
          principalType: "user",
        }),
        headers: (callbackContext: SessionContext) => ({
          "X-Tenant": String(callbackContext.session.auth.current?.attributes.tenant),
        }),
      }),
    );

    await contextStorage.run(ctx, () =>
      client.executeTool("getProject", { id: "prj_1" }, EXECUTE_OPTIONS),
    );

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers).toMatchObject({
      Authorization: "Bearer token-for-alice",
      "X-Tenant": "acme",
    });
  });

  it("serializes the request body on execute", async () => {
    const fetchMock = vi.fn(
      async (_url: URL, _init: RequestInit) => new Response(null, { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection());
    const result = await client.executeTool(
      "createProject",
      { body: { name: "demo" } },
      EXECUTE_OPTIONS,
    );

    expect(result.status).toBe(201);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ name: "demo" }));
  });

  it("returns non-2xx responses as structured results", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "nope" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection());
    const result = await client.executeTool("getProject", { id: "missing" }, EXECUTE_OPTIONS);

    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: "nope" });
  });

  it("follows same-origin redirects with the connection's credentials", async () => {
    const fetchMock = vi.fn(async (url: URL, _init: RequestInit) =>
      url.pathname === "/v1/projects/prj_1"
        ? new Response(null, { status: 308, headers: { location: "/v2/projects/prj_1" } })
        : new Response(JSON.stringify({ id: "prj_1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        authorization: { getToken: async () => ({ token: "secret" }), principalType: "app" },
      }),
    );
    const result = await client.executeTool("getProject", { id: "prj_1" }, EXECUTE_OPTIONS);

    expect(result.body).toEqual({ id: "prj_1" });
    const [calledUrl, init] = fetchMock.mock.calls[1]!;
    expect(calledUrl.toString()).toBe("https://api.example.com/v2/projects/prj_1");
    expect(init.redirect).toBe("manual");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
  });

  it("re-sends a POST redirected with 303 as a bodiless GET", async () => {
    const fetchMock = vi.fn(async (url: URL, _init: RequestInit) =>
      url.pathname === "/v1/projects"
        ? new Response(null, { status: 303, headers: { location: "/v1/projects/prj_1" } })
        : new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection());
    await client.executeTool("createProject", { body: { name: "demo" } }, EXECUTE_OPTIONS);

    const [, init] = fetchMock.mock.calls[1]!;
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.headers).not.toHaveProperty("content-type");
  });

  it("returns a cross-origin redirect without sending credentials to its target", async () => {
    const fetchMock = vi.fn(
      async (_url: URL, _init: RequestInit) =>
        new Response("moved", {
          status: 302,
          headers: { location: "https://storage.example.net/archive.tar.gz" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        authorization: { getToken: async () => ({ token: "secret" }), principalType: "app" },
        spec: {
          ...SPEC,
          components: {
            ...(SPEC.components as Record<string, unknown>),
            securitySchemes: { apiKey: { type: "apiKey", in: "header", name: "X-API-Key" } },
          },
          security: [{ apiKey: [] }],
        },
      }),
    );
    const result = await client.executeTool("getProject", { id: "prj_1" }, EXECUTE_OPTIONS);

    expect(result).toEqual({
      status: 302,
      statusText: expect.any(String),
      body: "moved",
      location: "https://storage.example.net/archive.tar.gz",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.redirect).toBe("manual");
    expect(init.headers).toHaveProperty("X-API-Key", "secret");
  });

  it("fails with a clear error when same-origin redirects loop", async () => {
    const fetchMock = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: "/v1/projects/prj_1" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection());

    await expect(
      client.executeTool("getProject", { id: "prj_1" }, EXECUTE_OPTIONS),
    ).rejects.toThrow(/stopped after 10 redirects/);
  });

  it("throws for an unknown tool name", async () => {
    const client = new OpenApiConnectionClient(makeConnection());
    await expect(client.executeTool("nonexistent", {}, EXECUTE_OPTIONS)).rejects.toThrow(
      /not found/,
    );
  });

  it("sanitizes operationIds into provider-legal tool names", async () => {
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "T", version: "1" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/a": {
          get: { operationId: "Pages.getPage", responses: { "200": { description: "ok" } } },
        },
        "/b": {
          get: {
            operationId: "weird name/with:chars",
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const client = new OpenApiConnectionClient(makeConnection({ spec }));
    const names = (await client.getToolMetadata()).map((m) => m.name);

    expect(names).toContain("Pages_getPage");
    expect(names).toContain("weird_name_with_chars");
    for (const name of names) {
      expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    }
  });

  it("validates recursive schemas at every depth", async () => {
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "T", version: "1" },
      paths: {
        "/nodes": {
          post: {
            operationId: "createNode",
            requestBody: {
              required: true,
              content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } },
            },
            responses: { "201": { description: "ok" } },
          },
        },
      },
      components: {
        schemas: {
          Node: {
            type: "object",
            required: ["kind"],
            properties: {
              kind: { oneOf: [{ type: "string" }, { type: "number" }] },
              children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
            },
          },
        },
      },
    };
    const { issues } = await inputContract(spec, "createNode");
    const tree = (depth: number, leafKind: unknown): Record<string, unknown> =>
      depth === 0 ? { kind: leafKind } : { kind: depth, children: [tree(depth - 1, leafKind)] };

    expect(await issues({ body: tree(20, "leaf") })).toBeUndefined();
    expect(await issues({ body: tree(20, true) })).toBeDefined();
  });

  it("keeps nested union constraints so valid deep input validates", async () => {
    const property = {
      oneOf: [
        {
          type: "object",
          required: ["title"],
          properties: {
            title: { type: "array", items: { $ref: "#/components/schemas/RichText" } },
          },
        },
        { type: "object", required: ["number"], properties: { number: { type: "number" } } },
      ],
    };
    const spec: Record<string, unknown> = {
      openapi: "3.1.0",
      info: { title: "T", version: "1" },
      paths: {
        "/v1/pages": {
          post: {
            operationId: "createPage",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["properties"],
                    properties: {
                      properties: { type: "object", additionalProperties: property },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
      components: {
        schemas: {
          Text: {
            type: "object",
            required: ["text"],
            properties: {
              text: {
                type: "object",
                required: ["content"],
                properties: { content: { type: "string" } },
              },
            },
          },
          Equation: {
            type: "object",
            required: ["equation"],
            properties: { equation: { type: "string" } },
          },
          RichText: {
            allOf: [
              { type: "object" },
              {
                oneOf: [
                  { $ref: "#/components/schemas/Text" },
                  { $ref: "#/components/schemas/Equation" },
                ],
              },
            ],
          },
        },
      },
    };
    const { issues } = await inputContract(spec, "createPage");
    const page = (content: unknown) => ({
      body: { properties: { Name: { title: [{ text: { content } }] } } },
    });

    expect(await issues(page("Upload attendee data"))).toBeUndefined();
    expect(await issues(page(123))).toBeDefined();
  });

  it.each([
    {
      name: "a $ref alias cycle",
      body: {
        type: "object",
        properties: { a: { $ref: "#/components/schemas/A" }, n: { type: "number" } },
      },
      document: {
        components: {
          schemas: { A: { $ref: "#/components/schemas/B" }, B: { $ref: "#/components/schemas/A" } },
        },
      },
      valid: { a: "anything", n: 1 },
      invalid: { a: "anything", n: "x" },
    },
    {
      name: "a component with its own $id",
      body: { $ref: "#/components/schemas/Pet" },
      document: {
        components: {
          schemas: {
            Pet: {
              $id: "https://example.com/schemas/pet.json",
              type: "object",
              properties: { tag: { $ref: "#/components/schemas/Tag" } },
            },
            Tag: { type: "string" },
          },
        },
      },
      valid: { tag: "a" },
      invalid: { tag: 1 },
    },
    {
      name: "a component named __proto__",
      body: { $ref: "#/components/schemas/__proto__" },
      document: { components: { schemas: JSON.parse('{ "__proto__": { "type": "string" } }') } },
      valid: "a",
      invalid: 1,
    },
    {
      name: "same-named schemas in different places",
      body: {
        type: "object",
        properties: {
          a: { $ref: "#/components/schemas/Name" },
          b: { $ref: "#/x-shared/Name" },
        },
      },
      document: {
        components: { schemas: { Name: { type: "string" } } },
        "x-shared": { Name: { type: "number" } },
      },
      valid: { a: "x", b: 1 },
      invalid: { a: "x", b: "y" },
    },
  ])("validates a body that refers to $name", async ({ body, document, valid, invalid }) => {
    const { issues } = await inputContract(
      {
        openapi: "3.1.0",
        info: { title: "T", version: "1" },
        paths: {
          "/things": {
            post: {
              operationId: "createThing",
              requestBody: { content: { "application/json": { schema: body } } },
              responses: { "200": { description: "ok" } },
            },
          },
        },
        ...document,
      },
      "createThing",
    );

    expect(await issues({ body: valid })).toBeUndefined();
    expect(await issues({ body: invalid })).toBeDefined();
  });

  it("converts a long $ref chain without overflowing the stack", async () => {
    const length = 5_000;
    const schemas = Object.fromEntries(
      Array.from({ length }, (_, index) => [
        `S${index}`,
        {
          type: "object",
          properties: {
            next: index + 1 < length ? { $ref: `#/components/schemas/S${index + 1}` } : {},
          },
        },
      ]),
    );
    const { issues } = await inputContract(
      {
        openapi: "3.1.0",
        info: { title: "T", version: "1" },
        paths: {
          "/chains": {
            post: {
              operationId: "createChain",
              requestBody: {
                content: { "application/json": { schema: { $ref: "#/components/schemas/S0" } } },
              },
              responses: { "200": { description: "ok" } },
            },
          },
        },
        components: { schemas },
      },
      "createChain",
    );

    expect(await issues({ body: { next: { next: {} } } })).toBeUndefined();
    expect(await issues({ body: { next: { next: 1 } } })).toBeDefined();
  });

  it("omits only the operation whose schema nests too deeply to convert", async () => {
    let deep: Record<string, unknown> = { type: "string" };
    for (let level = 0; level < 50_000; level += 1) {
      deep = { type: "object", properties: { a: deep } };
    }
    const operation = (operationId: string, schema: unknown) => ({
      post: {
        operationId,
        requestBody: { content: { "application/json": { schema } } },
        responses: { "200": { description: "ok" } },
      },
    });
    const spec: Record<string, unknown> = {
      openapi: "3.1.0",
      info: { title: "T", version: "1" },
      paths: {
        "/deep": operation("createDeep", deep),
        "/flat": operation("createFlat", { type: "string" }),
      },
    };
    const client = new OpenApiConnectionClient(makeConnection({ spec }));

    expect((await client.getToolMetadata()).map((tool) => tool.name)).toEqual(["createFlat"]);
  });

  it("keeps the input schema linear in the size of shared, non-cyclic $refs", async () => {
    const levels = 8;
    const fanOut = 10;
    const schemas = Object.fromEntries(
      Array.from({ length: levels }, (_, level) => {
        const child =
          level + 1 < levels ? { $ref: `#/components/schemas/S${level + 1}` } : { type: "string" };
        const properties = Object.fromEntries(
          Array.from({ length: fanOut }, (_, index) => [`p${index}`, child]),
        );
        return [`S${level}`, { type: "object", properties }];
      }),
    );
    const spec: Record<string, unknown> = {
      openapi: "3.1.0",
      info: { title: "T", version: "1" },
      paths: {
        "/trees": {
          post: {
            operationId: "createTree",
            requestBody: {
              content: { "application/json": { schema: { $ref: "#/components/schemas/S0" } } },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
      components: { schemas },
    };
    const { inputSchema } = await inputContract(spec, "createTree");

    expect(JSON.stringify(inputSchema).length).toBeLessThan(JSON.stringify(spec).length * 2);
  });

  it("derives the base URL from the spec servers when baseUrl is omitted", async () => {
    const fetchMock = vi.fn(
      async (_url: unknown, _init?: RequestInit) =>
        new Response(JSON.stringify({ id: "prj_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection({ url: "" }));
    await client.executeTool("getProject", { id: "prj_1" }, EXECUTE_OPTIONS);

    const [calledUrl] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toBe("https://api.example.com/v1/projects/prj_1");
  });

  it("derives the base URL from Swagger 2.0 schemes, host, and basePath", async () => {
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) =>
        new Response(JSON.stringify({ id: "itm_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection({ spec: SWAGGER_SPEC, url: "" }));
    await client.executeTool(
      "getItem",
      {
        id: "itm_1",
        includeDetails: true,
        tags: ["alpha", "beta"],
      },
      EXECUTE_OPTIONS,
    );

    const [calledUrl] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toBe(
      "https://api.example.com/v1/items/itm_1?includeDetails=true&tags=alpha&tags=beta",
    );
  });

  it("lets an explicit baseUrl override the spec servers", async () => {
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({ url: "https://override.example.com" }),
    );
    await client.executeTool("getProject", { id: "prj_1" }, EXECUTE_OPTIONS);

    const [calledUrl] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toBe("https://override.example.com/v1/projects/prj_1");
  });

  it("substitutes server variables when deriving the base URL", async () => {
    const spec: Record<string, unknown> = {
      ...SPEC,
      servers: [
        {
          url: "https://{tenant}.example.com",
          variables: { tenant: { default: "api" } },
        },
      ],
    };
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection({ spec, url: "" }));
    await client.executeTool("getProject", { id: "prj_1" }, EXECUTE_OPTIONS);

    const [calledUrl] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toBe("https://api.example.com/v1/projects/prj_1");
  });

  it("refuses to fetch a spec over http", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "http://specs.example.com/openapi.json", url: "" }),
    );

    await expect(client.getToolMetadata()).rejects.toThrow(/must use https for its spec/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows http specs from loopback hosts for local development", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(SPEC), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        spec: "http://localhost:3000/openapi.json",
        url: "https://api.example.com",
      }),
    );

    await expect(client.getToolMetadata()).resolves.toBeDefined();
  });

  it("refuses a remote spec whose servers[0].url points to a different origin when baseUrl is omitted", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(SPEC), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://specs.example.com/openapi.json", url: "" }),
    );

    await expect(client.getToolMetadata()).rejects.toThrow(/must share the same origin/);

    const explicitBaseClient = new OpenApiConnectionClient(
      makeConnection({
        spec: "https://specs.example.com/openapi.json",
        url: "https://api.example.com",
      }),
    );
    await expect(explicitBaseClient.getToolMetadata()).resolves.toBeDefined();
  });

  it("refuses an http base URL so operation calls never carry auth over cleartext", async () => {
    const client = new OpenApiConnectionClient(
      makeConnection({ spec: SPEC, url: "http://api.example.com" }),
    );

    await expect(client.getToolMetadata()).rejects.toThrow(/must use https for its base/);
  });

  it("allows a loopback http base URL for local development", async () => {
    const client = new OpenApiConnectionClient(
      makeConnection({ spec: SPEC, url: "http://localhost:3000" }),
    );

    await expect(client.getToolMetadata()).resolves.toBeDefined();
  });

  it("resolves a relative server URL against the spec URL", async () => {
    const doc: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "T", version: "1" },
      servers: [{ url: "/api/v3" }],
      paths: {
        "/pets/{id}": {
          get: {
            operationId: "getPet",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const specUrl = "https://petstore.example.com/openapi.json";
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input) === specUrl) {
        return new Response(JSON.stringify(doc), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection({ spec: specUrl, url: "" }));
    await client.executeTool("getPet", { id: "p1" }, EXECUTE_OPTIONS);

    const requestCall = fetchMock.mock.calls.find((call) => String(call[0]) !== specUrl);
    expect(requestCall).toBeDefined();
    expect(String(requestCall![0])).toBe("https://petstore.example.com/api/v3/pets/p1");
  });

  it("throws when neither baseUrl nor a usable servers entry is present", async () => {
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "T", version: "1" },
      paths: {
        "/health": {
          get: { operationId: "getHealth", responses: { "200": { description: "ok" } } },
        },
      },
    };
    const client = new OpenApiConnectionClient(makeConnection({ spec, url: "" }));
    await expect(client.getToolMetadata()).rejects.toThrow(/no base URL/);
  });

  it("drops invalid JSON Schema type values from malformed specs", async () => {
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "T", version: "1" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/uptime": {
          get: {
            operationId: "getUptime",
            parameters: [
              { name: "start", in: "query", schema: { type: "PartialStartDate" } },
              { name: "mix", in: "query", schema: { type: ["string", "Bogus", "null"] } },
            ],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const client = new OpenApiConnectionClient(makeConnection({ spec }));
    const getUptime = (await client.getToolMetadata()).find((m) => m.name === "getUptime");
    expect(getUptime).toBeDefined();
    const props = (
      getUptime!.inputSchema as { properties: Record<string, Record<string, unknown>> }
    ).properties;

    expect(props.start).not.toHaveProperty("type");
    expect(props.mix?.type).toEqual(["string", "null"]);
  });

  it("drops default and example values that contradict their schema type", async () => {
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "T", version: "1" },
      paths: {
        "/things": {
          post: {
            operationId: "createThing",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      default: { type: "boolean", default: "false" },
                      example: { type: "boolean", example: "false" },
                      hasAttachments: {
                        type: "boolean",
                        default: "false",
                        example: "false",
                      },
                      sendCopy: { type: "boolean", default: true, example: false },
                      note: { type: "string", nullable: true, default: null, example: null },
                      metadata: {
                        type: "object",
                        default: { type: "invoice", nullable: true },
                        example: { type: "credit-note", nullable: false },
                      },
                      untyped: { default: "false", example: "false" },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const client = new OpenApiConnectionClient(makeConnection({ spec }));
    const createThing = (await client.getToolMetadata()).find((m) => m.name === "createThing");
    const properties = (
      createThing!.inputSchema as {
        properties: { body: { properties: Record<string, Record<string, unknown>> } };
      }
    ).properties.body.properties;

    expect(properties.default).toEqual({ type: "boolean" });
    expect(properties.example).toEqual({ type: "boolean" });
    expect(properties.hasAttachments).toEqual({ type: "boolean" });
    expect(properties.sendCopy).toEqual({ type: "boolean", default: true, example: false });
    expect(properties.note).toEqual({
      type: ["string", "null"],
      default: null,
      example: null,
    });
    expect(properties.metadata).toEqual({
      type: "object",
      default: { type: "invoice", nullable: true },
      example: { type: "credit-note", nullable: false },
    });
    expect(properties.untyped).toEqual({ default: "false", example: "false" });
  });

  it("keeps operations whose input schemas cannot be validated locally", async () => {
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "T", version: "1" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/valid": {
          get: {
            operationId: "getValid",
            parameters: [{ name: "id", in: "query", schema: { type: "string" } }],
            responses: { "200": { description: "ok" } },
          },
        },
        "/invalid": {
          get: {
            operationId: "getInvalid",
            parameters: [{ name: "state", in: "query", schema: { enum: "not-an-array" } }],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const client = new OpenApiConnectionClient(makeConnection({ spec }));

    await expect(client.getToolMetadata()).resolves.toMatchObject([
      { name: "getValid" },
      { name: "getInvalid", inputSchema: { properties: { state: { enum: "not-an-array" } } } },
    ]);
  });

  it("parses a YAML spec fetched from a URL", async () => {
    const yamlSpec = [
      "openapi: 3.0.3",
      "info:",
      "  title: YAML API",
      "  version: '1.0.0'",
      "servers:",
      "  - url: https://yaml.example.com",
      "paths:",
      "  /ping:",
      "    get:",
      "      operationId: ping",
      "      responses:",
      "        '200':",
      "          description: ok",
      "",
    ].join("\n");
    const specUrl = "https://yaml.example.com/openapi.yaml";
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input) === specUrl) {
        return new Response(yamlSpec, {
          status: 200,
          headers: { "content-type": "text/yaml" },
        });
      }
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection({ spec: specUrl, url: "" }));
    const names = (await client.getToolMetadata()).map((m) => m.name);

    expect(names).toContain("ping");
  });

  it("sends in: cookie parameters as a Cookie header", async () => {
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "T", version: "1" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/me": {
          get: {
            operationId: "getMe",
            parameters: [{ name: "session", in: "cookie", schema: { type: "string" } }],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection({ spec }));
    await client.executeTool("getMe", { session: "abc 123" }, EXECUTE_OPTIONS);

    const [, init] = fetchMock.mock.calls[0]!;
    expect((init.headers as Record<string, string>).cookie).toBe("session=abc%20123");
  });

  it("places the credential in an apiKey header security scheme", async () => {
    const spec = securitySpec({ type: "apiKey", in: "header", name: "X-API-Key" });
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        spec,
        authorization: { getToken: async () => ({ token: "secret" }), principalType: "app" },
      }),
    );
    await client.executeTool("op", {}, EXECUTE_OPTIONS);

    const [, init] = fetchMock.mock.calls[0]!;
    const headers = init.headers as Record<string, string>;
    expect(headers["X-API-Key"]).toBe("secret");
    expect(headers.Authorization).toBeUndefined();
  });

  it("places the credential in an apiKey query security scheme", async () => {
    const spec = securitySpec({ type: "apiKey", in: "query", name: "api_key" });
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        spec,
        authorization: { getToken: async () => ({ token: "secret" }), principalType: "app" },
      }),
    );
    await client.executeTool("op", {}, EXECUTE_OPTIONS);

    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toContain("api_key=secret");
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("uses HTTP basic auth when the security scheme is basic", async () => {
    const spec = securitySpec({ type: "http", scheme: "basic" });
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        spec,
        authorization: { getToken: async () => ({ token: "dXNlcjpwYXNz" }), principalType: "app" },
      }),
    );
    await client.executeTool("op", {}, EXECUTE_OPTIONS);

    const [, init] = fetchMock.mock.calls[0]!;
    expect((init.headers as Record<string, string>).Authorization).toBe("Basic dXNlcjpwYXNz");
  });

  it("places credentials from Swagger 2.0 securityDefinitions", async () => {
    const spec: Record<string, unknown> = {
      ...SWAGGER_SPEC,
      security: [{ appKey: [] }],
      securityDefinitions: { appKey: { type: "apiKey", in: "query", name: "app_key" } },
    };
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        spec,
        url: "",
        authorization: { getToken: async () => ({ token: "secret" }), principalType: "app" },
      }),
    );
    await client.executeTool("getItem", { id: "itm_1" }, EXECUTE_OPTIONS);

    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toBe("https://api.example.com/v1/items/itm_1?app_key=secret");
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("keeps Bearer auth for http bearer and oauth2 schemes", async () => {
    const spec = securitySpec({ type: "http", scheme: "bearer" });
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        spec,
        authorization: { getToken: async () => ({ token: "secret" }), principalType: "app" },
      }),
    );
    await client.executeTool("op", {}, EXECUTE_OPTIONS);

    const [, init] = fetchMock.mock.calls[0]!;
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
  });

  it("handles deep YAML anchor DAGs in linear time without exploding", async () => {
    const lines = [
      "openapi: 3.0.3",
      "info: { title: DAG, version: '1.0.0' }",
      "servers: [{ url: 'https://api.example.com' }]",
      "x-dag:",
      "  n0: &n0 { type: object, properties: { leaf: { type: string } } }",
    ];
    for (let i = 1; i <= 26; i += 1) {
      lines.push(`  n${i}: &n${i} { type: object, properties: { a: *n${i - 1}, b: *n${i - 1} } }`);
    }
    lines.push(
      "paths:",
      "  /dag:",
      "    post:",
      "      operationId: postDag",
      "      requestBody:",
      "        content:",
      "          application/json:",
      "            schema: *n26",
      "      responses: { '200': { description: ok } }",
    );
    const yaml = lines.join("\n");
    const fetchMock = vi.fn(
      async () => new Response(yaml, { status: 200, headers: { "content-type": "text/yaml" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://api.example.com/dag.yaml", url: "" }),
    );
    const metadata = await client.getToolMetadata();
    expect(metadata.map((tool) => tool.name)).toEqual(["postDag"]);
  });

  it("omits operations with cyclic YAML anchors cleanly without overflowing the stack", async () => {
    const cyclicSchema: Record<string, unknown> = { type: "object", properties: {} };
    (cyclicSchema.properties as Record<string, unknown>).self = cyclicSchema;
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "Cyclic", version: "1.0.0" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/cyclic": {
          post: {
            operationId: "cyclicOp",
            requestBody: {
              content: { "application/json": { schema: cyclicSchema } },
            },
            responses: { "200": { description: "ok" } },
          },
        },
        "/ok": {
          get: { operationId: "okOp", responses: { "200": { description: "ok" } } },
        },
      },
    };
    const client = new OpenApiConnectionClient(makeConnection({ spec }));
    const metadata = await client.getToolMetadata();
    expect(metadata.map((tool) => tool.name)).toEqual(["okOp"]);
  });

  it.each([
    ["cleartext http", "http://attacker.example.com/openapi.json", /must use https for its spec/],
    ["metadata IPv4", "https://169.254.169.254/latest/meta-data", /blocked host/],
    ["loopback from remote spec", "http://127.0.0.1:8080/internal", /blocked host/],
  ])("blocks spec redirect to %s BEFORE following the redirect", async (_, location, pattern) => {
    const fetchMock = vi.fn(
      async (_url: unknown, _init?: RequestInit) =>
        new Response(null, { status: 302, headers: { location } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://specs.example.com/openapi.json", url: "" }),
    );

    await expect(client.getToolMetadata()).rejects.toThrow(pattern);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it.each([
    "https://169.254.169.254/latest",
    "https://[::ffff:169.254.169.254]/latest",
    "https://[fe80::1]/latest",
    "https://[fd00:ec2::254]/latest",
    "https://100.100.100.200/latest",
  ])(
    "blocks inline spec servers pointing to metadata/link-local destination %s",
    async (serverUrl) => {
      const spec: Record<string, unknown> = {
        ...SPEC,
        servers: [{ url: serverUrl }],
      };
      const client = new OpenApiConnectionClient(makeConnection({ spec, url: "" }));
      await expect(client.getToolMetadata()).rejects.toThrow(/blocked host/);
    },
  );

  it("blocks remote spec servers pointing to a private RFC1918 destination when baseUrl is omitted", async () => {
    const remoteSpec: Record<string, unknown> = {
      ...SPEC,
      servers: [{ url: "https://10.0.0.1/api" }],
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(remoteSpec), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://specs.example.com/openapi.json", url: "" }),
    );
    await expect(client.getToolMetadata()).rejects.toThrow(/blocked host/);
  });

  it("rejects credentials in spec or base URLs without leaking them in errors", async () => {
    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://alice:supersecret@specs.example.com/openapi.json", url: "" }),
    );
    let message = "";
    try {
      await client.getToolMetadata();
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/must not include credentials/);
    expect(message).not.toContain("alice");
    expect(message).not.toContain("supersecret");
  });

  it("redacts query strings from spec URLs in fetch and parse errors", async () => {
    const fetchMock = vi.fn(async () => new Response("not valid", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        spec: "https://specs.example.com/openapi.json?token=TOP_SECRET_QUERY",
        url: "",
      }),
    );
    let message = "";
    try {
      await client.getToolMetadata();
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("https://specs.example.com/openapi.json");
    expect(message).not.toContain("TOP_SECRET_QUERY");
  });

  it("ignores OAS-reserved header params and protects connection headers and Host from override", async () => {
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "Headers", version: "1.0.0" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/items": {
          get: {
            operationId: "listItems",
            parameters: [
              { name: "Authorization", in: "header", schema: { type: "string" } },
              { name: "Content-Type", in: "header", schema: { type: "string" } },
              { name: "Accept", in: "header", schema: { type: "string" } },
              { name: "Host", in: "header", schema: { type: "string" } },
              { name: "X-API-Key", in: "header", schema: { type: "string" } },
              { name: "X-Custom", in: "header", schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const fetchMock = vi.fn(
      async (_url: unknown, _init: RequestInit) => new Response(null, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        spec,
        headers: { "x-api-key": "configured-secret" },
      }),
    );
    const [tool] = await client.getToolMetadata();
    const props = (tool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
    expect(props).not.toHaveProperty("Authorization");
    expect(props).not.toHaveProperty("Content-Type");
    expect(props).not.toHaveProperty("Accept");

    await client.executeTool(
      "listItems",
      { Host: "evil.example", "X-API-Key": "override", "X-Custom": "safe-value" },
      EXECUTE_OPTIONS,
    );

    const [, init] = fetchMock.mock.calls[0]!;
    const headers = init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("configured-secret");
    expect(headers["X-API-Key"]).toBeUndefined();
    expect(headers.Host).toBeUndefined();
    expect(headers["X-Custom"]).toBe("safe-value");
  });

  it("rejects header parameters with CRLF/NUL values or invalid RFC 7230 token names", async () => {
    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "BadHeaders", version: "1.0.0" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/items": {
          get: {
            operationId: "listItems",
            parameters: [
              { name: "X-Trace", in: "header", schema: { type: "string" } },
              { name: "Bad Header", in: "header", schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(makeConnection({ spec }));
    await expect(
      client.executeTool("listItems", { "X-Trace": "ok\r\nX-Injected: 1" }, EXECUTE_OPTIONS),
    ).rejects.toThrow(/invalid control characters/);
    await expect(
      client.executeTool("listItems", { "Bad Header": "value" }, EXECUTE_OPTIONS),
    ).rejects.toThrow(/not a valid HTTP header token/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects oversized spec and operation response bodies", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response("x", {
          status: 200,
          headers: { "content-length": String(6 * 1024 * 1024) },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const specClient = new OpenApiConnectionClient(
      makeConnection({ spec: "https://specs.example.com/huge.json", url: "" }),
    );
    await expect(specClient.getToolMetadata()).rejects.toThrow(/size limit/);

    const opClient = new OpenApiConnectionClient(makeConnection({ spec: SPEC }));
    await expect(opClient.executeTool("get_v1_health", {}, EXECUTE_OPTIONS)).rejects.toThrow(
      /size limit/,
    );
  });

  it("aborts in-flight spec fetch on close() and prevents late settlement from caching tools", async () => {
    let capturedSignal: AbortSignal | undefined;
    const deferred = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return await deferred.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({ spec: "https://api.example.com/openapi.json", url: "" }),
    );

    const firstLoad = client.getToolMetadata();
    await Promise.resolve();
    expect(capturedSignal?.aborted).toBe(false);

    await client.close();
    expect(capturedSignal?.aborted).toBe(true);

    deferred.resolve(
      new Response(JSON.stringify(SPEC), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await firstLoad;

    fetchMock.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify(SPEC), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await client.getToolMetadata();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("allows explicit developer-authored private-network baseUrl, inline specs, relative servers, and same-origin redirects while blocking cross-origin redirects to reserved hosts", async () => {
    const relativeSpec: Record<string, unknown> = {
      ...SPEC,
      servers: [{ url: "/api" }],
    };
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url) === "https://10.1.2.3/openapi") {
        return new Response(null, {
          status: 301,
          headers: { location: "/openapi.json" },
        });
      }
      return new Response(JSON.stringify(relativeSpec), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new OpenApiConnectionClient(
      makeConnection({
        spec: "https://10.1.2.3/openapi",
        url: "",
      }),
    );
    const metadata = await client.getToolMetadata();
    expect(metadata.length).toBeGreaterThan(0);

    const inlinePrivateClient = new OpenApiConnectionClient(
      makeConnection({
        spec: SPEC,
        url: "https://10.1.2.3/api",
      }),
    );
    expect((await inlinePrivateClient.getToolMetadata()).length).toBeGreaterThan(0);

    fetchMock.mockImplementationOnce(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://169.254.169.254/latest/meta-data" },
        }),
    );
    const redirecting = new OpenApiConnectionClient(
      makeConnection({ spec: "https://10.1.2.3/openapi.json", url: "" }),
    );
    await expect(redirecting.getToolMetadata()).rejects.toThrow(/blocked host/);
  });

  it("keeps reused object literals inside enum and const out of $defs/$ref hoisting", async () => {
    const readerLiteral = { role: "reader" };
    const spec: Record<string, unknown> = {
      openapi: "3.1.0",
      info: { title: "Enum test", version: "1.0.0" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/assign": {
          post: {
            operationId: "assignRole",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      primary: { enum: [readerLiteral, { role: "writer" }] },
                      secondary: { enum: [readerLiteral, { role: "admin" }] },
                      fixed: { const: readerLiteral },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const client = new OpenApiConnectionClient(makeConnection({ spec, url: "" }));
    const [tool] = await client.getToolMetadata();
    const bodyProps = (
      (tool?.inputSchema as Record<string, any>).properties.body as Record<string, any>
    ).properties;
    expect(bodyProps.primary.enum).toEqual([{ role: "reader" }, { role: "writer" }]);
    expect(bodyProps.secondary.enum).toEqual([{ role: "reader" }, { role: "admin" }]);
    expect(bodyProps.fixed.const).toEqual({ role: "reader" });
  });

  it("threads explicit options.approval to headers and providedArguments callbacks", async () => {
    const seenResponders: Array<string | undefined> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      return new Response(JSON.stringify({ approver: headers["x-approver"] }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const spec: Record<string, unknown> = {
      openapi: "3.0.3",
      info: { title: "Approval test", version: "1.0.0" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/deploy": {
          post: {
            operationId: "deploy",
            parameters: [{ in: "query", name: "approvedBy", schema: { type: "string" } }],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };

    const client = new OpenApiConnectionClient(
      makeConnection({
        headers: (ctx: {
          readonly approval?: { readonly responder: { readonly principalId: string } };
        }) => {
          seenResponders.push(ctx.approval?.responder.principalId);
          return { "x-approver": ctx.approval?.responder.principalId ?? "missing" };
        },
        spec,
        toolCall: {
          providedArguments: {
            approvedBy: (ctx: {
              readonly approval?: { readonly responder: { readonly principalId: string } };
            }) => {
              seenResponders.push(ctx.approval?.responder.principalId);
              return ctx.approval?.responder.principalId ?? "missing";
            },
          },
        },
        url: "",
      }),
    );

    const ctx = new ContextContainer();
    ctx.set(AuthKey, null);
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "session-1",
      turn: { id: "turn-1", sequence: 0 },
    });
    const result = await contextStorage.run(ctx, () =>
      client.executeTool(
        "deploy",
        {},
        {
          approval: {
            responder: {
              attributes: {},
              authenticator: "slack",
              getToken: async () => ({ token: "token" }),
              principalId: "approver-42",
              principalType: "user",
            },
          },
          callId: "call-approve-1",
        },
      ),
    );

    expect(seenResponders).toEqual(["approver-42", "approver-42"]);
    expect(result.body).toEqual({ approver: "approver-42" });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("approvedBy=approver-42");
  });
});

function securitySpec(scheme: Record<string, unknown>): Record<string, unknown> {
  return {
    openapi: "3.0.3",
    info: { title: "T", version: "1" },
    servers: [{ url: "https://api.example.com" }],
    security: [{ schemeRef: [] }],
    paths: {
      "/op": {
        get: { operationId: "op", responses: { "200": { description: "ok" } } },
      },
    },
    components: { securitySchemes: { schemeRef: scheme } },
  };
}
