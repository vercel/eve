import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildOpaqueTypesStub,
  buildUniqueSymbolStub,
  collectFilesRecursively,
  createOptionalNativeStubPlugin,
  loadDeclaration,
  withEmittedDeclarations,
} from "./_shared.mjs";
import {
  buildChatAdapterSharedStub,
  buildSlackWebApiStub,
  buildWorkflowUtilsStub,
  createFailFastValidationPlugin,
  createNoEvalPlugin,
  json5ShimPlugin,
  mcpPlugins,
  msStubBuilder,
  preserveOpenTelemetryApiSingleton,
  rewriteWorkflowCoreDuplex,
  shadcnRegistryBanner,
  stubCoreQuickJSEntrypoint,
  stubCoreWorldFactories,
  workflowWorldLocalVersionPlugin,
} from "./plugins.mjs";

const require = createRequire(import.meta.url);
const entryFile = (path) => fileURLToPath(new URL(`./entries/${path}`, import.meta.url));
const vendored = (compiledPath) => ({ kind: "vendored", compiledPath });
const EXTERNAL = { kind: "external" };
const stub = (stubBaseName, build) => ({ kind: "stub", stubBaseName, build });
const mod = (packageName, config = {}) => ({ packageName, compiledPath: packageName, ...config });
const appendIndexReexport = (target) => (copier) => async (context) => {
  await copier(context);
  await writeFile(join(context.destinationRoot, "index.d.ts"), target, "utf8");
};

const MCP_SERVER_DECLARATION = `
export interface CallToolRequest {
  readonly params: {
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly name: string;
  };
}

export type McpJsonObject = Readonly<Record<string, unknown>>;

export interface McpRequestHandlerExtra {
  readonly mcpReq: {
    /** The request's \`_meta\`, without the reserved \`io.modelcontextprotocol/*\` keys. */
    readonly _meta?: Readonly<Record<string, unknown>>;
    /** The reserved \`io.modelcontextprotocol/*\` keys the request carried. */
    readonly envelope?: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  };
}

export interface McpToolAnnotations {
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
  readonly readOnlyHint?: boolean;
}

export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[];
}

export type StandardSchemaResult<TOutput> =
  | { readonly value: TOutput; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaIssue[] };

export interface StandardSchemaWithJSON<TInput = unknown, TOutput = TInput> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly types?: { readonly input: TInput; readonly output: TOutput };
    readonly validate: (
      value: unknown,
    ) => StandardSchemaResult<TOutput> | Promise<StandardSchemaResult<TOutput>>;
    readonly jsonSchema: {
      readonly input: (options: { readonly target: string }) => Record<string, unknown>;
      readonly output: (options: { readonly target: string }) => Record<string, unknown>;
    };
  };
}

export interface StandardSchemaV1<TInput = unknown, TOutput = TInput> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly types?: { readonly input: TInput; readonly output: TOutput };
  };
}

export interface CacheHint {
  readonly cacheScope?: "private" | "public";
  readonly ttlMs?: number;
}

export type CacheableResultMethod =
  | "prompts/list"
  | "resources/list"
  | "resources/read"
  | "resources/templates/list"
  | "server/discover"
  | "tools/list";

export interface McpServerOptions {
  readonly cacheHints?: Partial<Record<CacheableResultMethod, CacheHint>>;
  readonly capabilities?: McpJsonObject;
  readonly instructions?: string;
  readonly maxToolInputElements?: number;
}

export declare class Server {
  constructor(info: { readonly name: string; readonly version: string }, options?: McpServerOptions);
  setRequestHandler<Result>(
    method: "tools/list",
    handler: (
      request: { readonly params: Readonly<Record<string, unknown>> },
      context: McpRequestHandlerExtra,
    ) => Result | Promise<Result>,
  ): void;
  setRequestHandler<Result>(
    method: "tools/call",
    handler: (
      request: CallToolRequest,
      context: McpRequestHandlerExtra,
    ) => Result | Promise<Result>,
  ): void;
  /** Spec methods validated by the SDK's own wire schemas. */
  setRequestHandler<Result>(
    method: "resources/list" | "resources/read" | "resources/templates/list",
    handler: (
      request: { readonly params?: McpJsonObject },
      context: McpRequestHandlerExtra,
    ) => Result | Promise<Result>,
  ): void;
  /** Custom (non-spec) methods: params are validated by the given schema. */
  setRequestHandler<TParams, Result>(
    method: string,
    schemas: { readonly params: StandardSchemaV1<unknown, TParams> },
    handler: (params: TParams, context: McpRequestHandlerExtra) => Result | Promise<Result>,
  ): void;
}

export declare class McpServer {
  readonly server: Server;
  constructor(info: { readonly name: string; readonly version: string }, options?: McpServerOptions);
  registerTool<TInput = unknown, TOutput = TInput>(
    name: string,
    config: {
      readonly annotations?: McpToolAnnotations;
      readonly description?: string;
      readonly inputSchema: StandardSchemaWithJSON<TInput, TOutput>;
      readonly outputSchema?: StandardSchemaWithJSON;
    },
    callback: (
      input: TOutput,
      context: McpRequestHandlerExtra,
    ) => unknown | Promise<unknown>,
  ): void;
}

export declare class ProtocolError extends Error {
  constructor(code: number, message: string, data?: unknown);
  readonly code: number;
  readonly data?: unknown;
}

export declare const ProtocolErrorCode: {
  readonly InternalError: -32603;
  readonly InvalidParams: -32602;
  readonly InvalidRequest: -32600;
  readonly MethodNotFound: -32601;
};

/** A resource miss, with data \`{ uri }\`. */
export declare class ResourceNotFoundError extends ProtocolError {
  constructor(uri: string, message?: string);
}

export interface McpRequestContext {
  readonly era: "legacy" | "modern";
  readonly requestInfo: Request;
}

export interface McpHandler {
  close(): Promise<void>;
  fetch(request: Request, options?: { readonly parsedBody?: unknown }): Promise<Response>;
}

export declare function fromJsonSchema<T = unknown>(
  schema: Readonly<Record<string, unknown>>,
): StandardSchemaWithJSON<T, T>;

export declare function hostHeaderValidationResponse(
  request: Request,
  allowedHostnames: readonly string[],
): Response | undefined;

export declare function originValidationResponse(
  request: Request,
  allowedOriginHostnames: readonly string[],
): Response | undefined;

export declare function createMcpHandler(
  factory: (context: McpRequestContext) => McpServer | Server | Promise<McpServer | Server>,
  options?: {
    readonly legacy?: "reject" | "stateless";
    readonly maxRequestBodySize?: number;
    readonly onerror?: (error: Error) => void;
    readonly responseMode?: "auto" | "json" | "stream";
  },
): McpHandler;
`;

const AI_SDK_PROVIDER_REWRITES = {
  "@ai-sdk/provider": vendored("@ai-sdk/provider"),
  "@ai-sdk/provider-utils": vendored("@ai-sdk/provider-utils"),
  "zod/v4": vendored("zod"),
};

const agentRunsPackageRoot = dirname(require.resolve("@vercel/agent-runs/package.json"));
const agentRunsSources = (await collectFilesRecursively(join(agentRunsPackageRoot, "src"), [".ts"]))
  .filter((file) => !file.endsWith(".test.ts"))
  .map((file) => relative(agentRunsPackageRoot, file).replaceAll("\\", "/"))
  .sort();

async function workflowCoreDeclarationFiles({ distDir }) {
  return (await collectFilesRecursively(distDir, [".d.ts"]))
    .map((file) => relative(distDir, file).replaceAll("\\", "/"))
    .sort()
    .map((file) => ({
      source: file,
      output: file === "workflow.d.ts" ? "_workflow-vm.d.ts" : file,
    }));
}

export const MODULES = [
  mod("@agentclientprotocol/sdk", {
    bundling: "standalone",
    declarations: {
      files: [{ source: "v1/stable/acp.d.ts", output: "v1/stable/acp.d.ts" }],
      wrap: appendIndexReexport('export * from "./v1/stable/acp.js";\n'),
    },
  }),
  mod("@ai-sdk/anthropic", { declarations: { rewrites: AI_SDK_PROVIDER_REWRITES } }),
  mod("@cfworker/json-schema", {
    bundling: "standalone",
    platform: "neutral",
    declaration: await loadDeclaration("@cfworker/json-schema.d.ts"),
  }),
  mod("chat", { declaration: 'export * from "chat";\n' }),
  mod("@chat-adapter/slack", {
    entries: [
      { outputPath: "index" },
      { input: "@chat-adapter/slack/blocks", outputPath: "blocks" },
      { input: "@chat-adapter/slack/webhook", outputPath: "webhook" },
      { input: "@chat-adapter/slack/format", outputPath: "format" },
      { input: "@chat-adapter/slack/api", outputPath: "api" },
    ],
    plugins: [createOptionalNativeStubPlugin(["bufferutil", "utf-8-validate"])],
    declarations: {
      discoverExtraFiles: (distEntries) =>
        distEntries.filter((entry) => /^types-.*\.d\.ts$/u.test(entry)),
      files: [
        { source: "index.d.ts", output: "index.d.ts" },
        { source: "blocks.d.ts", output: "blocks.d.ts" },
        { source: "webhook.d.ts", output: "webhook.d.ts" },
        { source: "format.d.ts", output: "format.d.ts" },
        { source: "api.d.ts", output: "api.d.ts" },
      ],
      rewrites: {
        chat: vendored("chat"),
        "@chat-adapter/shared": stub("_chat-adapter-shared", buildChatAdapterSharedStub),
        "@slack/web-api": stub("_slack-web-api", buildSlackWebApiStub),
      },
    },
  }),
  mod("@chat-adapter/state-memory", { declarations: { rewrites: { chat: vendored("chat") } } }),
  mod("@chat-adapter/twilio", {
    entries: [
      { outputPath: "index" },
      { input: "@chat-adapter/twilio/api", outputPath: "api" },
      { input: "@chat-adapter/twilio/webhook", outputPath: "webhook" },
      { input: "@chat-adapter/twilio/voice", outputPath: "voice" },
      { input: "@chat-adapter/twilio/format", outputPath: "format" },
    ],
    declarations: {
      files: [
        { source: "index.d.ts", output: "index.d.ts" },
        { source: "api.d.ts", output: "api.d.ts" },
        { source: "webhook.d.ts", output: "webhook.d.ts" },
        { source: "voice.d.ts", output: "voice.d.ts" },
        { source: "format.d.ts", output: "format.d.ts" },
      ],
      rewrites: { chat: vendored("chat") },
    },
  }),
  mod("@clack/core", {
    bundling: "standalone",
    declarations: { files: [{ source: "index.d.mts", output: "index.d.ts" }], rewrites: {} },
  }),
  mod("chokidar", { bundling: "standalone", declaration: await loadDeclaration("chokidar.d.ts") }),
  mod("commander", {
    bundling: "standalone",
    declarations: async ({ destinationRoot, packageInfo }) => {
      const source = await readFile(join(packageInfo.packageRoot, "typings", "index.d.ts"), "utf8");
      await writeFile(join(destinationRoot, "index.d.ts"), source, "utf8");
    },
  }),
  mod("croner", { bundling: "standalone", declaration: await loadDeclaration("croner.d.ts") }),
  mod("eventsource-parser", {
    compiledPath: "eventsource-parser/stream",
    typeOnly: true,
    declarations: { files: [{ source: "stream.d.ts", output: "index.d.ts" }] },
  }),
  mod("env-runner", {
    entries: [
      {
        input: entryFile("env-runner.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("env-runner.d.ts"),
      },
      {
        entry: "dist/runners/node-worker/worker.mjs",
        outputPath: "node-worker",
        declaration: "export {};\n",
      },
    ],
  }),
  mod("@eve/catalog", {
    bundling: "standalone",
    fingerprintFiles: [
      "../../tsconfig.json",
      "package.json",
      "src/index.ts",
      "tsconfig.build.json",
      "tsconfig.json",
    ],
    declarations: { declarationRoot: "dist/src", wrap: withEmittedDeclarations },
  }),
  mod("@ai-sdk/google", { declarations: { rewrites: AI_SDK_PROVIDER_REWRITES } }),
  mod("immer", { bundling: "standalone", declaration: await loadDeclaration("immer.d.ts") }),
  mod("jose", { declaration: await loadDeclaration("jose.d.ts") }),
  mod("js-yaml", {
    bundling: "standalone",
    entries: [
      {
        input: entryFile("js-yaml.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("js-yaml.d.ts"),
      },
    ],
  }),
  mod("jsonc-parser", {
    bundling: "standalone",
    declaration: await loadDeclaration("jsonc-parser.d.ts"),
  }),
  mod("@types/json-schema", {
    compiledPath: "json-schema",
    typeOnly: true,
    declarations: { declarationRoot: ".", files: [{ source: "index.d.ts", output: "index.d.ts" }] },
  }),
  mod("just-secrets", {
    bundling: "standalone",
    fingerprintFiles: ["src/windows.ps1"],
    declarations: { declarationRoot: "src", discoverExtraFiles: () => ["windows.ps1"] },
  }),
  mod("marked", { bundling: "standalone", declaration: await loadDeclaration("marked.d.ts") }),
  mod("@ai-sdk/mcp", {
    plugins: mcpPlugins,
    declarations: { rewrites: AI_SDK_PROVIDER_REWRITES },
  }),
  mod("@modelcontextprotocol/server", {
    chunkGroup: "workflow",
    plugins: [createFailFastValidationPlugin()],
    entries: [
      { entry: "dist/index.mjs", outputPath: "index", declaration: MCP_SERVER_DECLARATION },
    ],
    platform: "neutral",
  }),
  mod("@ai-sdk/openai", { declarations: { rewrites: AI_SDK_PROVIDER_REWRITES } }),
  mod("@opentelemetry/api", {
    entry: "build/esm/index.js",
    declaration: await loadDeclaration("@opentelemetry/api.d.ts"),
    plugins: [preserveOpenTelemetryApiSingleton],
  }),
  mod("@opentelemetry/otlp-transformer", {
    declaration: await loadDeclaration("@opentelemetry/otlp-transformer.d.ts"),
  }),
  mod("@ai-sdk/otel", {
    external: (source) => source === "ai" || source.startsWith("ai/"),
    declarations: {
      rewrites: {
        ai: EXTERNAL,
        "@ai-sdk/provider": vendored("@ai-sdk/provider"),
        "@ai-sdk/provider-utils": vendored("@ai-sdk/provider-utils"),
        "@opentelemetry/api": vendored("@opentelemetry/api"),
      },
    },
  }),
  mod("@photon-ai/chat-adapter-imessage", {
    declarations: {
      rewrites: {
        chat: vendored("chat"),
        "@chat-adapter/shared": stub("_chat-adapter-shared", () => "export {};\n"),
        "@spectrum-ts/core": stub(
          "_spectrum-core",
          () =>
            "export type AppUrl = unknown;\nexport type ContentBuilder = unknown;\nexport type SpectrumInstance = unknown;\n",
        ),
        "@spectrum-ts/imessage": stub(
          "_spectrum-imessage",
          () =>
            "export type CustomizedMiniAppInput = unknown;\nexport type IMessageMessageEffect = string;\n",
        ),
      },
    },
  }),
  mod("@linqapp/chat-sdk-adapter", {
    declarations: {
      rewrites: {
        chat: vendored("chat"),
        "@linqapp/sdk": EXTERNAL,
        standardwebhooks: EXTERNAL,
      },
    },
  }),
  mod("picocolors", {
    bundling: "standalone",
    declaration: await loadDeclaration("picocolors.d.ts"),
  }),
  mod("@ai-sdk/provider", {
    declarations: { rewrites: { "json-schema": vendored("json-schema") } },
  }),
  mod("@ai-sdk/provider-utils", {
    typeOnly: true,
    declarations: {
      rewrites: {
        "@ai-sdk/provider": vendored("@ai-sdk/provider"),
        "@standard-schema/spec": vendored("@standard-schema/spec"),
        "@workflow/serde": vendored("@workflow/serde"),
        "eventsource-parser/stream": vendored("eventsource-parser/stream"),
        "zod/v3": vendored("zod"),
        "zod/v4": vendored("zod"),
        "zod/v4/core": EXTERNAL,
      },
    },
  }),
  mod("run", { bundling: "standalone", declarations: true }),
  mod("semver", { bundling: "standalone", declaration: await loadDeclaration("semver.d.ts") }),
  mod("@shadcn/registry", {
    compiledPath: "shadcn-registry",
    entries: [
      {
        input: entryFile("shadcn-registry.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("shadcn-registry.d.ts"),
      },
    ],
    bundling: "standalone",
    privateCopies: ["zod"],
    plugins: [json5ShimPlugin],
    banner: shadcnRegistryBanner,
  }),
  mod("@standard-schema/spec", { typeOnly: true, declarations: true }),
  mod("@vercel/agent-runs", {
    entries: ["index", "delegation", "otel", "ai-sdk"].map((name) => ({
      entry: `src/${name}.ts`,
      outputPath: name,
    })),
    fingerprintFiles: [
      "../../tsconfig.json",
      "package.json",
      "tsconfig.build.json",
      "tsconfig.json",
      ...agentRunsSources,
    ],
    declarations: {
      declarationRoot: "dist/src",
      files: "recursive",
      rewrites: {
        "@ai-sdk/otel": vendored("@ai-sdk/otel"),
        "@opentelemetry/api": vendored("@opentelemetry/api"),
        ai: EXTERNAL,
      },
      wrap: withEmittedDeclarations,
    },
  }),
  mod("@vercel/blob", {
    entry: "dist/index.js",
    declarations: {
      files: "recursive",
      rewrites: { "node:http": EXTERNAL, stream: EXTERNAL, undici: EXTERNAL },
    },
  }),
  mod("@vercel/connect", { declarations: { files: "top-level" } }),
  mod("@vercel/detect-agent", {
    bundling: "standalone",
    entries: [
      {
        input: entryFile("@vercel/detect-agent.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("@vercel/detect-agent.d.ts"),
      },
    ],
  }),
  mod("@vercel/oidc", {
    entries: [
      {
        input: entryFile("@vercel/oidc.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("@vercel/oidc.d.ts"),
      },
    ],
  }),
  mod("@vercel/otel", {
    entry: "dist/node/index.js",
    declaration: await loadDeclaration("@vercel/otel.d.ts"),
  }),
  mod("@vercel/queue", {
    entry: "dist/index.mjs",
    declarations: { files: "top-level" },
  }),
  mod("@vercel/sandbox", {
    packageJsonName: "@vercel/sandbox",
    plugins: [createOptionalNativeStubPlugin(["fsevents"])],
    declarations: {
      files: "recursive",
      rewrites: {
        "@workflow/serde": stub("_workflow-serde", buildUniqueSymbolStub),
        "async-retry": stub("_async-retry", buildOpaqueTypesStub),
        fs: EXTERNAL,
        stream: EXTERNAL,
        zod: vendored("zod"),
      },
    },
  }),
  mod("@vercel/sdk", {
    bundling: "standalone",
    entries: [
      {
        input: entryFile("@vercel/sdk.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("@vercel/sdk.d.ts"),
      },
    ],
  }),
  mod("@vercel/schedules", { declarations: { files: "top-level" } }),
  mod("@workflow/core", {
    plugins: [stubCoreWorldFactories(), stubCoreQuickJSEntrypoint()],
    entries: [
      { entry: "dist/serialization.js", outputPath: "serialization" },
      { entry: "dist/runtime/helpers.js", outputPath: "runtime/helpers" },
      { outputPath: "index" },
      {
        entry: "dist/workflow/index.js",
        outputPath: "workflow",
        declaration: `export * from "./workflow/index.js";\nexport type { PendingQueueDrain } from "./_workflow-vm.js";\n`,
      },
      { input: "@workflow/core/runtime", outputPath: "runtime" },
      { entry: "dist/private.js", outputPath: "private" },
    ],
    declarations: {
      files: workflowCoreDeclarationFiles,
      wrap: rewriteWorkflowCoreDuplex,
      rewrites: {
        "@opentelemetry/api": vendored("@opentelemetry/api"),
        "@standard-schema/spec": vendored("@standard-schema/spec"),
        "@workflow/errors": vendored("@workflow/errors"),
        "@workflow/serde": stub("_workflow-serde", buildUniqueSymbolStub),
        "@workflow/utils": stub("_workflow-utils", buildWorkflowUtilsStub),
        "@workflow/world": vendored("@workflow/world"),
        "@workflow/world/attributes-validation": vendored("@workflow/world"),
        devalue: stub("_devalue", buildOpaqueTypesStub),
        ms: stub("_ms", msStubBuilder("scripts/vendor-compiled/@workflow/core.mjs")),
        zod: vendored("zod"),
        "quickjs-wasi": stub("_quickjs-wasi", buildOpaqueTypesStub),
      },
    },
  }),
  mod("@workflow/errors", {
    chunkGroup: "workflow",
    platform: "neutral",
    entries: [{ outputPath: "index" }, { input: "@workflow/errors/ansi", outputPath: "ansi" }],
    sharedSpecifiers: { "@workflow/errors": "index", "@workflow/errors/ansi": "ansi" },
    declarations: {
      rewrites: { ms: stub("_ms", msStubBuilder("scripts/vendor-compiled/@workflow/errors.mjs")) },
      discoverExtraFiles: (distEntries) =>
        distEntries.filter((name) => name === "error-codes.d.ts" || name === "ansi.d.ts"),
    },
  }),
  mod("@workflow/serde", { typeOnly: true, declarations: true }),
  mod("@workflow/world", {
    entries: [{ input: entryFile("workflow-world.mjs"), outputPath: "index" }],
    declarations: {
      files: "recursive",
      rewrites: { zod: vendored("zod"), "zod/v4": vendored("zod") },
    },
  }),
  mod("@workflow/world-local", {
    declaration: await loadDeclaration("workflow-world-local.d.ts"),
    plugins: [workflowWorldLocalVersionPlugin],
  }),
  mod("@workflow/world-vercel"),
  mod("zod", {
    chunkGroup: "client",
    plugins: [createNoEvalPlugin()],
    entries: [
      { declaration: await loadDeclaration("zod.d.ts"), input: "zod", outputPath: "index" },
      { input: "zod/v4/core", outputPath: "v4/core" },
      { input: "zod/v3", outputPath: "v3" },
      { input: "zod/v4/locales/en.js", outputPath: "v4/locales/en" },
    ],
    platform: "neutral",
    sharedSpecifiers: {
      zod: "index",
      "zod/v3": "v3",
      "zod/v4": "index",
      "zod/v4/core": "v4/core",
      "zod/v4/locales/en.js": "v4/locales/en",
    },
  }),
  mod("zod-validation-error", {
    chunkGroup: "client",
    declaration: await loadDeclaration("zod-validation-error.d.ts"),
    platform: "neutral",
  }),
];
