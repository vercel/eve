import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { collectFilesRecursively } from "./_shared.mjs";

const require = createRequire(import.meta.url);

function patchMcpSourcePlugin(name, replacements) {
  let patched = false;
  return {
    name: `eve-ai-sdk-mcp-${name}`,
    transform(code, id) {
      if (!id.replaceAll("\\", "/").endsWith("/@ai-sdk/mcp/dist/index.js")) {
        return null;
      }
      let next = code;
      for (const [source, replacement] of replacements) {
        if (!next.includes(source)) {
          throw new Error(`@ai-sdk/mcp source for the ${name} patch changed.`);
        }
        next = next.replace(source, replacement);
      }
      patched = true;
      return { code: next, map: null };
    },
    buildEnd() {
      if (!patched) {
        throw new Error(`@ai-sdk/mcp ${name} patch was not applied.`);
      }
    },
  };
}

export const mcpPlugins = [
  patchMcpSourcePlugin("supported-protocol-version-fallback", [
    [
      [
        '\t\t\t\t\tif (!supportedVersions.includes(this.protocolVersion) && supportedVersions.some((version) => version <= "2025-11-25" && SUPPORTED_PROTOCOL_VERSIONS.includes(version))) throw new MCPClientError({',
        '\t\t\t\t\t\tmessage: `MCP server rejected protocol version ${this.protocolVersion} during discovery. Server-supported versions: ${supportedVersions.join(", ")}. The client does not automatically switch to legacy initialization after this error. If this is a known legacy server, set protocolVersionDiscovery: false to use initialize.`,',
        "\t\t\t\t\t\tcode: error.code,",
        "\t\t\t\t\t\tdata: error.data,",
        "\t\t\t\t\t\tstatusCode: error.statusCode,",
        "\t\t\t\t\t\turl: error.url,",
        "\t\t\t\t\t\tresponseBody: error.responseBody,",
        "\t\t\t\t\t\tcause: error",
        "\t\t\t\t\t});",
      ].join("\n"),
      `\t\t\t\t\tconst protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.find(
\t\t\t\t\t\t(version) =>
\t\t\t\t\t\t\tversion !== LATEST_PROTOCOL_VERSION && supportedVersions.includes(version),
\t\t\t\t\t);
\t\t\t\t\tif (protocolVersion !== void 0) {
\t\t\t\t\t\tthis.protocolVersion = protocolVersion;
\t\t\t\t\t\treturn false;
\t\t\t\t\t}`,
    ],
    [
      '\t\t\tthis.protocolEra = "legacy";\n\t\t\tthis.protocolVersion = LATEST_LEGACY_PROTOCOL_VERSION;\n\t\t\tthis.setTransportProtocolVersion(this.protocolVersion);',
      `\t\t\tthis.protocolEra = "legacy";
\t\t\tif (this.protocolVersion === LATEST_PROTOCOL_VERSION) {
\t\t\t\tthis.protocolVersion = LATEST_LEGACY_PROTOCOL_VERSION;
\t\t\t}
\t\t\tthis.setTransportProtocolVersion(this.protocolVersion);`,
    ],
    [
      'method: "initialize",\n\t\t\t\t\tparams: {\n\t\t\t\t\t\tprotocolVersion: LATEST_LEGACY_PROTOCOL_VERSION,\n\t\t\t\t\t\tcapabilities: this.clientCapabilities,',
      `method: "initialize",
\t\t\t\t\tparams: {
\t\t\t\t\t\tprotocolVersion: this.protocolVersion,
\t\t\t\t\t\tcapabilities: this.clientCapabilities,`,
    ],
  ]),
  patchMcpSourcePlugin("single-inbound-sse-stream", [
    [
      "\t\tif (!this.inboundSseConnection) this.startInboundSse();\n\t}\n\tisModernProtocol() {",
      "\t\tif (this.sessionId) this.startInboundSse();\n\t}\n\tisModernProtocol() {",
    ],
    [
      "\t\tif (this.isModernProtocol()) return;\n\t\tthis.openInboundSse(triedAuth, resumeToken).catch((error) => {",
      `\t\tif (this.isModernProtocol() || this.inboundSseConnection) return;
\t\tconst pending = { close() {} };
\t\tthis.inboundSseConnection = pending;
\t\tthis.openInboundSse(triedAuth, resumeToken).finally(() => {
\t\t\tif (this.inboundSseConnection === pending) this.inboundSseConnection = void 0;
\t\t}).catch((error) => {`,
    ],
    [
      "\t\t\tthis.inboundReconnectAttempts = 0;\n\t\t\tprocessEvents().catch((error) => {",
      `\t\t\tthis.inboundReconnectAttempts = 0;
\t\t\tconst connection = this.inboundSseConnection;
\t\t\tprocessEvents().finally(() => {
\t\t\t\tif (this.inboundSseConnection === connection) this.inboundSseConnection = void 0;
\t\t\t}).catch((error) => {`,
    ],
  ]),
  patchMcpSourcePlugin("bounded-session-termination", [
    [
      `\t\t\t\tawait this.fetchFn(this.url.href, {
\t\t\t\t\tmethod: "DELETE",
\t\t\t\t\theaders,
\t\t\t\t\tsignal: options?.signal,
\t\t\t\t\tredirect: this.redirectMode
\t\t\t\t}).catch(() => void 0);`,
      `\t\t\t\tconst deadline = new AbortController();
\t\t\t\tconst timer = setTimeout(() => deadline.abort(), 5e3);
\t\t\t\tawait this.fetchFn(this.url.href, {
\t\t\t\t\tmethod: "DELETE",
\t\t\t\t\theaders,
\t\t\t\t\tsignal: options?.signal ?? deadline.signal,
\t\t\t\t\tredirect: this.redirectMode
\t\t\t\t}).catch(() => void 0).finally(() => clearTimeout(timer));`,
    ],
  ]),
];

export function createFailFastValidationPlugin() {
  const source = `function createDefaultAjvInstance(engineClass) {
\tconst ajv = new engineClass({
\t\tstrict: false,
\t\tvalidateFormats: true,
\t\tvalidateSchema: false,
\t\tallErrors: true
\t});`;
  let patched = false;
  return {
    name: "eve-mcp-fail-fast-validation",
    buildStart() {
      patched = false;
    },
    transform(code, id) {
      if (
        !/\/@modelcontextprotocol\/server\/dist\/ajvProvider-[^/]+\.mjs$/.test(
          id.replaceAll("\\", "/"),
        )
      ) {
        return null;
      }
      if (code.split(source).length !== 2) {
        throw new Error("MCP SDK default Ajv configuration changed.");
      }
      patched = true;
      return {
        code: code.replace(source, source.replace("allErrors: true", "allErrors: false")),
        map: null,
      };
    },
    buildEnd(error) {
      if (!error && !patched)
        throw new Error("MCP SDK fail-fast validation patch was not applied.");
    },
  };
}

const openTelemetryApiCommonJsEntry = require.resolve("@opentelemetry/api");
export const openTelemetryApiEsmEntry = join(
  dirname(openTelemetryApiCommonJsEntry),
  "..",
  "esm",
  "index.js",
);
export const preserveOpenTelemetryApiSingleton = {
  name: "eve:preserve-opentelemetry-api-singleton",
  resolveId(source) {
    return source === "@opentelemetry/api" ? openTelemetryApiEsmEntry : null;
  },
};

const ZOD_EVAL_PROBE_SOURCE = `    try {
        const F = Function;
        new F("");
        return true;
    }
    catch (_) {
        return false;
    }`;

export function createNoEvalPlugin() {
  let patched = false;
  return {
    name: "eve-zod-no-eval",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").endsWith("/zod/v4/core/util.js")) {
        return null;
      }
      if (!code.includes(ZOD_EVAL_PROBE_SOURCE)) {
        throw new Error("Zod's allowsEval probe changed.");
      }
      patched = true;
      return { code: code.replace(ZOD_EVAL_PROBE_SOURCE, "    return false;"), map: null };
    },
    buildEnd(error) {
      if (!error && !patched) {
        throw new Error("Zod's allowsEval probe was not patched.");
      }
    },
  };
}

const CORE_WORLD_FACTORY_STUB_ID = "\0eve-core-world-factory-stub";

export function stubCoreWorldFactories() {
  return {
    name: "eve:stub-core-world-factories",
    resolveId(source, importer) {
      if (source !== "@workflow/world-local" && source !== "@workflow/world-vercel") return null;
      if (typeof importer !== "string") return null;
      if (!importer.replaceAll("\\", "/").includes("/@workflow/core/")) return null;
      return CORE_WORLD_FACTORY_STUB_ID;
    },
    load(id) {
      if (id !== CORE_WORLD_FACTORY_STUB_ID) return null;
      return [
        "export function createWorld() {",
        '  throw new Error("Unsupported in eve: @workflow/core createWorld(). ' +
          'eve selects and wires the workflow world explicitly at build time.");',
        "}",
        "",
      ].join("\n");
    },
  };
}

const CORE_QUICKJS_ENTRYPOINT_STUB_ID = "\0eve-core-quickjs-entrypoint-stub";

export function stubCoreQuickJSEntrypoint() {
  return {
    name: "eve:stub-core-quickjs-entrypoint",
    resolveId(source, importer) {
      if (!/^\.\/(?:runtime\/)?quickjs-entrypoint\.js$/u.test(source)) return null;
      if (typeof importer !== "string") return null;
      if (!importer.replaceAll("\\", "/").includes("/@workflow/core/")) return null;
      return CORE_QUICKJS_ENTRYPOINT_STUB_ID;
    },
    load(id) {
      if (id !== CORE_QUICKJS_ENTRYPOINT_STUB_ID) return null;
      return [
        "export async function runWorkflowWithQuickJS() {",
        '  throw new Error("Unsupported in eve: QuickJS workflow VM. ' +
          'eve uses the Node.js workflow VM.");',
        "}",
        "",
      ].join("\n");
    },
  };
}

export function rewriteWorkflowCoreDuplex(copyDeclarations) {
  return async (context) => {
    await copyDeclarations(context);
    for (const path of await collectFilesRecursively(context.destinationRoot, [".d.ts"])) {
      const source = await readFile(path, "utf8");
      const portable = source.replace(/Request\[(?:"duplex"|'duplex')\]/g, '"half"');
      if (source !== portable) await writeFile(path, portable);
    }
  };
}

export function msStubBuilder(emittedBy) {
  return (names, moduleName) => {
    const lines = [
      `// Auto-generated stub for \`${moduleName}\` types referenced by a vendored .d.ts.`,
      `// Emitted by ${emittedBy}.`,
      ``,
    ];
    for (const name of [...names].sort()) {
      lines.push(
        name === "StringValue"
          ? `export type StringValue = string;`
          : `export type ${name} = unknown;`,
      );
    }
    return `${lines.join("\n")}\n`;
  };
}

export function buildWorkflowUtilsStub(names, moduleName) {
  const lines = [
    `// Auto-generated stub for \`${moduleName}\` types referenced by a vendored .d.ts.`,
    `// Emitted by scripts/vendor-compiled/@workflow/core.mjs.`,
    ``,
  ];
  for (const name of [...names].sort()) {
    if (name === "PromiseWithResolvers") {
      lines.push(
        `export interface PromiseWithResolvers<T = unknown> {`,
        `  promise: Promise<T>;`,
        `  resolve(value: T | PromiseLike<T>): void;`,
        `  reject(reason?: unknown): void;`,
        `}`,
      );
    } else {
      lines.push(`export type ${name} = unknown;`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function resolveWorkflowWorldLocalVersion() {
  let currentPath = dirname(require.resolve("@workflow/world-local"));
  while (true) {
    const manifestPath = join(currentPath, "package.json");
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (manifest.name === "@workflow/world-local" && typeof manifest.version === "string") {
        return manifest.version;
      }
    } catch {}
    const parentPath = dirname(currentPath);
    if (parentPath === currentPath) {
      throw new Error("Failed to resolve @workflow/world-local package version.");
    }
    currentPath = parentPath;
  }
}

const workflowWorldLocalVersion = resolveWorkflowWorldLocalVersion();

export const workflowWorldLocalVersionPlugin = {
  name: "eve-workflow-world-local-version",
  transform(source, id) {
    if (!id.replaceAll("\\", "/").endsWith("/@workflow/world-local/dist/init.js")) {
      return undefined;
    }
    const bundledVersionSource = "version: 'bundled',";
    if (!source.includes(bundledVersionSource)) {
      throw new Error("Failed to find the bundled @workflow/world-local version fallback.");
    }
    return {
      code: source.replace(
        bundledVersionSource,
        `version: ${JSON.stringify(workflowWorldLocalVersion)},`,
      ),
      map: null,
    };
  },
};

export const json5ShimPlugin = {
  name: "eve-json5-shim",
  resolveId(source) {
    return source === "json5" ? "eve-json5-shim" : undefined;
  },
  load(id) {
    if (id !== "eve-json5-shim") return undefined;
    return {
      code: `
import { parse as parseJsonc, printParseErrorCode } from "jsonc-parser";
export function parse(source) {
  const errors = [];
  const value = parseJsonc(source, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const error = errors[0];
    throw new SyntaxError(printParseErrorCode(error.error) + " at offset " + error.offset);
  }
  return value;
}
export default { parse };
`,
      moduleType: "js",
    };
  },
};

export const shadcnRegistryBanner = `/* oxlint-disable */
import { fileURLToPath as __eveFileURLToPath } from "node:url";
import { dirname as __eveDirname } from "node:path";
const __filename = __eveFileURLToPath(import.meta.url);
const __dirname = __eveDirname(__filename);`;

export function buildChatAdapterSharedStub(names, moduleName) {
  const declarations = {
    EncryptedTokenData: `export interface EncryptedTokenData {
  data: string;
  iv: string;
  tag: string;
}`,
    decodeKey: `export declare function decodeKey(rawKey: string): Buffer;`,
  };
  const lines = [
    `// Auto-generated stub for \`${moduleName}\` types referenced by a vendored .d.ts.`,
    `// Emitted by scripts/vendor-compiled/@chat-adapter/slack.mjs.`,
    ``,
  ];
  for (const name of [...names].sort()) {
    if (Object.prototype.hasOwnProperty.call(declarations, name)) {
      lines.push(declarations[name]);
    } else {
      lines.push(`export type ${name} = unknown;`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function buildSlackWebApiStub(names, moduleName) {
  const lines = [
    `// Auto-generated stub for \`${moduleName}\` types referenced by a vendored .d.ts.`,
    `// Emitted by scripts/vendor-compiled/@chat-adapter/slack.mjs.`,
    ``,
  ];
  for (const name of [...names].sort()) {
    if (name === "WebClient") {
      lines.push(`export declare class WebClient {
  constructor(...args: any[]);
  [key: string]: any;
}`);
    } else {
      lines.push(`export type ${name} = unknown;`);
    }
  }
  return `${lines.join("\n")}\n`;
}
