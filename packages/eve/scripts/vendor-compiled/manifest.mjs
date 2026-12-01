import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildOpaqueTypesStub,
  buildUniqueSymbolStub,
  collectFilesRecursively,
  createDeclarationCopier,
  createOptionalNativeStubPlugin,
  loadDeclaration,
  recursiveDeclarationFiles,
  topLevelDeclarationFiles,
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
  {
    packageName: "@agentclientprotocol/sdk",
    compiledPath: "@agentclientprotocol/sdk",
    bundling: "standalone",
    copyDeclarations: async (context) => {
      await createDeclarationCopier({
        files: [{ source: "v1/stable/acp.d.ts", output: "v1/stable/acp.d.ts" }],
      })(context);
      await writeFile(
        join(context.destinationRoot, "index.d.ts"),
        'export * from "./v1/stable/acp.js";\n',
        "utf8",
      );
    },
  },
  {
    packageName: "@ai-sdk/anthropic",
    compiledPath: "@ai-sdk/anthropic",
    copyDeclarations: createDeclarationCopier({ rewrites: { ...AI_SDK_PROVIDER_REWRITES } }),
  },
  {
    packageName: "@cfworker/json-schema",
    compiledPath: "@cfworker/json-schema",
    bundling: "standalone",
    platform: "neutral",
    declaration: await loadDeclaration("@cfworker/json-schema.d.ts"),
  },
  {
    packageName: "chat",
    compiledPath: "chat",
    declaration: 'export * from "chat";\n',
  },
  {
    packageName: "@chat-adapter/slack",
    compiledPath: "@chat-adapter/slack",
    entries: [
      { outputPath: "index" },
      { input: "@chat-adapter/slack/blocks", outputPath: "blocks" },
      { input: "@chat-adapter/slack/webhook", outputPath: "webhook" },
      { input: "@chat-adapter/slack/format", outputPath: "format" },
      { input: "@chat-adapter/slack/api", outputPath: "api" },
    ],
    plugins: [createOptionalNativeStubPlugin(["bufferutil", "utf-8-validate"])],
    copyDeclarations: createDeclarationCopier({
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
    }),
  },
  {
    packageName: "@chat-adapter/state-memory",
    compiledPath: "@chat-adapter/state-memory",
    copyDeclarations: createDeclarationCopier({ rewrites: { chat: vendored("chat") } }),
  },
  {
    packageName: "@chat-adapter/twilio",
    compiledPath: "@chat-adapter/twilio",
    entries: [
      { outputPath: "index" },
      { input: "@chat-adapter/twilio/api", outputPath: "api" },
      { input: "@chat-adapter/twilio/webhook", outputPath: "webhook" },
      { input: "@chat-adapter/twilio/voice", outputPath: "voice" },
      { input: "@chat-adapter/twilio/format", outputPath: "format" },
    ],
    copyDeclarations: createDeclarationCopier({
      files: [
        { source: "index.d.ts", output: "index.d.ts" },
        { source: "api.d.ts", output: "api.d.ts" },
        { source: "webhook.d.ts", output: "webhook.d.ts" },
        { source: "voice.d.ts", output: "voice.d.ts" },
        { source: "format.d.ts", output: "format.d.ts" },
      ],
      rewrites: { chat: vendored("chat") },
    }),
  },
  {
    packageName: "@clack/core",
    compiledPath: "@clack/core",
    bundling: "standalone",
    copyDeclarations: createDeclarationCopier({
      files: [{ source: "index.d.mts", output: "index.d.ts" }],
      rewrites: {},
    }),
  },
  {
    packageName: "chokidar",
    compiledPath: "chokidar",
    bundling: "standalone",
    declaration: await loadDeclaration("chokidar.d.ts"),
  },
  {
    packageName: "commander",
    compiledPath: "commander",
    bundling: "standalone",
    copyDeclarations: async ({ destinationRoot, packageInfo }) => {
      const source = await readFile(join(packageInfo.packageRoot, "typings", "index.d.ts"), "utf8");
      await writeFile(join(destinationRoot, "index.d.ts"), source, "utf8");
    },
  },
  {
    packageName: "croner",
    compiledPath: "croner",
    bundling: "standalone",
    declaration: await loadDeclaration("croner.d.ts"),
  },
  {
    packageName: "eventsource-parser",
    compiledPath: "eventsource-parser/stream",
    typeOnly: true,
    copyDeclarations: createDeclarationCopier({
      files: [{ source: "stream.d.ts", output: "index.d.ts" }],
    }),
  },
  {
    packageName: "env-runner",
    compiledPath: "env-runner",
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
  },
  {
    packageName: "@eve/catalog",
    compiledPath: "@eve/catalog",
    bundling: "standalone",
    fingerprintFiles: [
      "../../tsconfig.json",
      "package.json",
      "src/index.ts",
      "tsconfig.build.json",
      "tsconfig.json",
    ],
    copyDeclarations: withEmittedDeclarations(
      createDeclarationCopier({ declarationRoot: "dist/src" }),
    ),
  },
  {
    packageName: "@ai-sdk/google",
    compiledPath: "@ai-sdk/google",
    copyDeclarations: createDeclarationCopier({ rewrites: { ...AI_SDK_PROVIDER_REWRITES } }),
  },
  {
    packageName: "immer",
    compiledPath: "immer",
    bundling: "standalone",
    declaration: await loadDeclaration("immer.d.ts"),
  },
  {
    packageName: "jose",
    compiledPath: "jose",
    declaration: await loadDeclaration("jose.d.ts"),
  },
  {
    packageName: "js-yaml",
    compiledPath: "js-yaml",
    entries: [
      {
        input: entryFile("js-yaml.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("js-yaml.d.ts"),
      },
    ],
    bundling: "standalone",
  },
  {
    packageName: "jsonc-parser",
    compiledPath: "jsonc-parser",
    bundling: "standalone",
    declaration: await loadDeclaration("jsonc-parser.d.ts"),
  },
  {
    packageName: "@types/json-schema",
    compiledPath: "json-schema",
    typeOnly: true,
    copyDeclarations: createDeclarationCopier({
      declarationRoot: ".",
      files: [{ source: "index.d.ts", output: "index.d.ts" }],
    }),
  },
  {
    packageName: "just-secrets",
    compiledPath: "just-secrets",
    bundling: "standalone",
    fingerprintFiles: ["src/windows.ps1"],
    copyDeclarations: createDeclarationCopier({
      declarationRoot: "src",
      discoverExtraFiles: () => ["windows.ps1"],
    }),
  },
  {
    packageName: "marked",
    compiledPath: "marked",
    bundling: "standalone",
    declaration: await loadDeclaration("marked.d.ts"),
  },
  {
    packageName: "@ai-sdk/mcp",
    compiledPath: "@ai-sdk/mcp",
    plugins: mcpPlugins,
    copyDeclarations: createDeclarationCopier({ rewrites: { ...AI_SDK_PROVIDER_REWRITES } }),
  },
  {
    packageName: "@modelcontextprotocol/server",
    compiledPath: "@modelcontextprotocol/server",
    chunkGroup: "workflow",
    plugins: [createFailFastValidationPlugin()],
    entries: [
      {
        entry: "dist/index.mjs",
        outputPath: "index",
        declaration: MCP_SERVER_DECLARATION,
      },
    ],
    platform: "neutral",
  },
  {
    packageName: "@ai-sdk/openai",
    compiledPath: "@ai-sdk/openai",
    copyDeclarations: createDeclarationCopier({ rewrites: { ...AI_SDK_PROVIDER_REWRITES } }),
  },
  {
    packageName: "@opentelemetry/api",
    compiledPath: "@opentelemetry/api",
    entry: "build/esm/index.js",
    declaration: await loadDeclaration("@opentelemetry/api.d.ts"),
    plugins: [preserveOpenTelemetryApiSingleton],
  },
  {
    packageName: "@opentelemetry/otlp-transformer",
    compiledPath: "@opentelemetry/otlp-transformer",
    declaration: await loadDeclaration("@opentelemetry/otlp-transformer.d.ts"),
  },
  {
    packageName: "@ai-sdk/otel",
    compiledPath: "@ai-sdk/otel",
    external: (source) => source === "ai" || source.startsWith("ai/"),
    copyDeclarations: createDeclarationCopier({
      rewrites: {
        ai: EXTERNAL,
        "@ai-sdk/provider": vendored("@ai-sdk/provider"),
        "@ai-sdk/provider-utils": vendored("@ai-sdk/provider-utils"),
        "@opentelemetry/api": vendored("@opentelemetry/api"),
      },
    }),
  },
  {
    packageName: "@photon-ai/chat-adapter-imessage",
    compiledPath: "@photon-ai/chat-adapter-imessage",
    copyDeclarations: createDeclarationCopier({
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
    }),
  },
  {
    packageName: "@linqapp/chat-sdk-adapter",
    compiledPath: "@linqapp/chat-sdk-adapter",
    copyDeclarations: createDeclarationCopier({
      rewrites: {
        chat: vendored("chat"),
        "@linqapp/sdk": EXTERNAL,
        standardwebhooks: EXTERNAL,
      },
    }),
  },
  {
    packageName: "picocolors",
    compiledPath: "picocolors",
    bundling: "standalone",
    declaration: await loadDeclaration("picocolors.d.ts"),
  },
  {
    packageName: "@ai-sdk/provider",
    compiledPath: "@ai-sdk/provider",
    copyDeclarations: createDeclarationCopier({
      rewrites: { "json-schema": vendored("json-schema") },
    }),
  },
  {
    packageName: "@ai-sdk/provider-utils",
    compiledPath: "@ai-sdk/provider-utils",
    typeOnly: true,
    copyDeclarations: createDeclarationCopier({
      rewrites: {
        "@ai-sdk/provider": vendored("@ai-sdk/provider"),
        "@standard-schema/spec": vendored("@standard-schema/spec"),
        "@workflow/serde": vendored("@workflow/serde"),
        "eventsource-parser/stream": vendored("eventsource-parser/stream"),
        "zod/v3": vendored("zod"),
        "zod/v4": vendored("zod"),
        "zod/v4/core": EXTERNAL,
      },
    }),
  },
  {
    packageName: "run",
    compiledPath: "run",
    bundling: "standalone",
    copyDeclarations: createDeclarationCopier(),
  },
  {
    packageName: "semver",
    compiledPath: "semver",
    bundling: "standalone",
    declaration: await loadDeclaration("semver.d.ts"),
  },
  {
    packageName: "@shadcn/registry",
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
  },
  {
    packageName: "@standard-schema/spec",
    compiledPath: "@standard-schema/spec",
    typeOnly: true,
    copyDeclarations: createDeclarationCopier(),
  },
  {
    packageName: "@vercel/agent-runs",
    compiledPath: "@vercel/agent-runs",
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
    copyDeclarations: withEmittedDeclarations(
      createDeclarationCopier({
        declarationRoot: "dist/src",
        files: recursiveDeclarationFiles,
        rewrites: {
          "@ai-sdk/otel": vendored("@ai-sdk/otel"),
          "@opentelemetry/api": vendored("@opentelemetry/api"),
          ai: EXTERNAL,
        },
      }),
    ),
  },
  {
    packageName: "@vercel/blob",
    compiledPath: "@vercel/blob",
    copyDeclarations: createDeclarationCopier({
      files: recursiveDeclarationFiles,
      rewrites: {
        "node:http": EXTERNAL,
        stream: EXTERNAL,
        undici: EXTERNAL,
      },
    }),
    entry: "dist/index.js",
  },
  {
    packageName: "@vercel/connect",
    compiledPath: "@vercel/connect",
    copyDeclarations: createDeclarationCopier({ files: topLevelDeclarationFiles }),
  },
  {
    packageName: "@vercel/detect-agent",
    compiledPath: "@vercel/detect-agent",
    bundling: "standalone",
    entries: [
      {
        input: entryFile("@vercel/detect-agent.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("@vercel/detect-agent.d.ts"),
      },
    ],
  },
  {
    packageName: "@vercel/oidc",
    compiledPath: "@vercel/oidc",
    entries: [
      {
        input: entryFile("@vercel/oidc.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("@vercel/oidc.d.ts"),
      },
    ],
  },
  {
    packageName: "@vercel/otel",
    compiledPath: "@vercel/otel",
    entry: "dist/node/index.js",
    declaration: await loadDeclaration("@vercel/otel.d.ts"),
  },
  {
    packageName: "@vercel/queue",
    compiledPath: "@vercel/queue",
    entry: "dist/index.mjs",
    copyDeclarations: createDeclarationCopier({ files: topLevelDeclarationFiles }),
  },
  {
    packageName: "@vercel/sandbox",
    packageJsonName: "@vercel/sandbox",
    compiledPath: "@vercel/sandbox",
    plugins: [createOptionalNativeStubPlugin(["fsevents"])],
    copyDeclarations: createDeclarationCopier({
      files: recursiveDeclarationFiles,
      rewrites: {
        "@workflow/serde": stub("_workflow-serde", buildUniqueSymbolStub),
        "async-retry": stub("_async-retry", buildOpaqueTypesStub),
        fs: EXTERNAL,
        stream: EXTERNAL,
        zod: vendored("zod"),
      },
    }),
  },
  {
    packageName: "@vercel/sdk",
    compiledPath: "@vercel/sdk",
    bundling: "standalone",
    entries: [
      {
        input: entryFile("@vercel/sdk.mjs"),
        outputPath: "index",
        declaration: await loadDeclaration("@vercel/sdk.d.ts"),
      },
    ],
  },
  {
    packageName: "@vercel/schedules",
    compiledPath: "@vercel/schedules",
    copyDeclarations: createDeclarationCopier({ files: topLevelDeclarationFiles }),
  },
  {
    packageName: "@workflow/core",
    compiledPath: "@workflow/core",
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
    copyDeclarations: rewriteWorkflowCoreDuplex(
      createDeclarationCopier({
        files: workflowCoreDeclarationFiles,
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
      }),
    ),
  },
  {
    packageName: "@workflow/errors",
    compiledPath: "@workflow/errors",
    chunkGroup: "workflow",
    platform: "neutral",
    entries: [{ outputPath: "index" }, { input: "@workflow/errors/ansi", outputPath: "ansi" }],
    sharedSpecifiers: { "@workflow/errors": "index", "@workflow/errors/ansi": "ansi" },
    copyDeclarations: createDeclarationCopier({
      rewrites: {
        ms: stub("_ms", msStubBuilder("scripts/vendor-compiled/@workflow/errors.mjs")),
      },
      discoverExtraFiles: (distEntries) =>
        distEntries.filter((name) => name === "error-codes.d.ts" || name === "ansi.d.ts"),
    }),
  },
  {
    packageName: "@workflow/serde",
    compiledPath: "@workflow/serde",
    typeOnly: true,
    copyDeclarations: createDeclarationCopier(),
  },
  {
    packageName: "@workflow/world",
    compiledPath: "@workflow/world",
    entries: [{ input: entryFile("workflow-world.mjs"), outputPath: "index" }],
    copyDeclarations: createDeclarationCopier({
      files: recursiveDeclarationFiles,
      rewrites: {
        zod: vendored("zod"),
        "zod/v4": vendored("zod"),
      },
    }),
  },
  {
    packageName: "@workflow/world-local",
    compiledPath: "@workflow/world-local",
    declaration: await loadDeclaration("workflow-world-local.d.ts"),
    plugins: [workflowWorldLocalVersionPlugin],
  },
  {
    packageName: "@workflow/world-vercel",
    compiledPath: "@workflow/world-vercel",
  },
  {
    packageName: "zod",
    compiledPath: "zod",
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
  },
  {
    packageName: "zod-validation-error",
    compiledPath: "zod-validation-error",
    chunkGroup: "client",
    declaration: await loadDeclaration("zod-validation-error.d.ts"),
    platform: "neutral",
  },
];
