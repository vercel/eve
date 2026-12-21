import { Buffer } from "node:buffer";

import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
} from "@modelcontextprotocol/server";

import type { SessionAuthContext } from "#channel/types.js";
import type {
  McpListedResource,
  McpReadResourceContent,
  McpServerFeature,
} from "#channels/mcp/streamable-http-server.js";
import { createLogger, logError } from "#context/logging.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

/** JSON-serializable MCP `_meta` object attached to a tool, resource, or resource content item. */
export type McpMeta = Readonly<Record<string, unknown>>;

/** Context passed to an {@link McpResource} `read` callback during `resources/read`. */
export interface McpResourceReadContext {
  /** Authenticated caller for the MCP request. */
  readonly auth: SessionAuthContext;
  /** Abort signal cancelled when the client disconnects. */
  readonly signal: AbortSignal;
  /** Requested resource URI. */
  readonly uri: string;
}

/** Structured body returned by an {@link McpResource} `read` callback. */
export type McpResourceContent =
  | {
      /** UTF-8 text body of the resource. */
      readonly text: string;
      /** Override the resource's declared MIME type for this response. */
      readonly mimeType?: string;
      /** Override the resource's declared `_meta` on the returned content item. */
      readonly _meta?: McpMeta;
    }
  | {
      /** Binary body of the resource, encoded as base64 on the wire. */
      readonly bytes: Uint8Array;
      /** Override the resource's declared MIME type for this response. */
      readonly mimeType?: string;
      /** Override the resource's declared `_meta` on the returned content item. */
      readonly _meta?: McpMeta;
    };

/** Static or dynamic MCP resource served by {@link mcpChannel}. */
export interface McpResource {
  /** Unique resource URI, such as `ui://app/approval-card`. */
  readonly uri: string;
  /** Human-readable name returned in `resources/list`. */
  readonly name: string;
  /** Optional description returned in `resources/list`. */
  readonly description?: string;
  /** MIME type of the resource. Defaults to `text/html;profile=mcp-app` for `ui://` URIs. */
  readonly mimeType?: string;
  /** Optional MCP `_meta` included on `resources/list` and by default on `resources/read` contents. */
  readonly _meta?: McpMeta;
  /**
   * Returns the resource body for `resources/read`, or `undefined` to answer
   * with resource not found.
   */
  read(
    context: McpResourceReadContext,
  ):
    | string
    | Uint8Array
    | McpResourceContent
    | undefined
    | Promise<string | Uint8Array | McpResourceContent | undefined>;
}

export const MCP_UI_EXTENSION = "io.modelcontextprotocol/ui";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s]+$/u;
const SKILL_URI_PREFIX = "skill://";
const UI_URI_PREFIX = "ui://";

const log = createLogger("mcp.resources");

export interface NormalizedMcpResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly _meta?: JsonObject;
  readonly read: McpResource["read"];
}

export function validateMcpToolMeta(
  toolMeta: Readonly<Record<string, McpMeta>> | undefined,
): ReadonlyMap<string, JsonObject> {
  const normalized = new Map<string, JsonObject>();
  if (toolMeta === undefined) return normalized;
  if (typeof toolMeta !== "object" || toolMeta === null || Array.isArray(toolMeta)) {
    throw new TypeError("mcpChannel toolMeta must be a plain object keyed by tool name.");
  }
  for (const [name, value] of Object.entries(toolMeta)) {
    if (value === undefined) continue;
    try {
      normalized.set(name, parseJsonObject(value));
    } catch {
      throw new TypeError(`mcpChannel toolMeta["${name}"] must be a JSON-serializable object.`);
    }
  }
  return normalized;
}

export function validateMcpResources(
  resources: readonly McpResource[] | undefined,
): readonly NormalizedMcpResource[] {
  if (resources === undefined) return [];
  if (!Array.isArray(resources)) {
    throw new TypeError("mcpChannel resources must be an array.");
  }
  const seen = new Set<string>();
  const normalized: NormalizedMcpResource[] = [];
  for (const resource of resources) {
    if (typeof resource !== "object" || resource === null) {
      throw new TypeError("Each mcpChannel resource must be an object.");
    }
    if (typeof resource.uri !== "string" || !URI_SCHEME_PATTERN.test(resource.uri)) {
      throw new Error(
        `mcpChannel resource uri "${String(resource.uri)}" must be a valid URI with a scheme and no whitespace.`,
      );
    }
    if (resource.uri.toLowerCase().startsWith(SKILL_URI_PREFIX)) {
      throw new Error(
        `mcpChannel resource "${resource.uri}" cannot use the "skill://" scheme. Enable skills: true to serve agent skills.`,
      );
    }
    if (seen.has(resource.uri)) {
      throw new Error(`mcpChannel resource URI "${resource.uri}" is registered more than once.`);
    }
    if (typeof resource.name !== "string" || resource.name.trim().length === 0) {
      throw new Error(`mcpChannel resource "${resource.uri}" requires a non-empty name.`);
    }
    if (resource.description !== undefined && typeof resource.description !== "string") {
      throw new TypeError(`mcpChannel resource "${resource.uri}" description must be a string.`);
    }
    if (
      resource.mimeType !== undefined &&
      (typeof resource.mimeType !== "string" || resource.mimeType.trim().length === 0)
    ) {
      throw new Error(`mcpChannel resource "${resource.uri}" mimeType must be a non-empty string.`);
    }
    if (typeof resource.read !== "function") {
      throw new TypeError(`mcpChannel resource "${resource.uri}" requires a read function.`);
    }
    let meta: JsonObject | undefined;
    if (resource._meta !== undefined) {
      try {
        meta = parseJsonObject(resource._meta);
      } catch {
        throw new TypeError(
          `mcpChannel resource "${resource.uri}" _meta must be a JSON-serializable object.`,
        );
      }
    }
    const mimeType =
      resource.mimeType ??
      (resource.uri.toLowerCase().startsWith(UI_URI_PREFIX) ? MCP_APP_MIME_TYPE : undefined);
    const entry: {
      -readonly [K in keyof NormalizedMcpResource]: NormalizedMcpResource[K];
    } = {
      name: resource.name,
      read: resource.read,
      uri: resource.uri,
    };
    if (resource.description !== undefined) entry.description = resource.description;
    if (meta !== undefined) entry._meta = meta;
    if (mimeType !== undefined) entry.mimeType = mimeType;
    seen.add(resource.uri);
    normalized.push(entry);
  }
  return normalized;
}

export function createMcpResourcesFeature(input: {
  readonly auth: SessionAuthContext;
  readonly resources: readonly NormalizedMcpResource[];
}): McpServerFeature {
  const byUri = new Map(input.resources.map((resource) => [resource.uri, resource]));
  const uiMimeTypes = collectUiMimeTypes(input.resources);
  const capabilities: Record<string, Readonly<Record<string, unknown>>> = {
    resources: { listChanged: false },
  };
  if (uiMimeTypes.length > 0) {
    capabilities.extensions = {
      [MCP_UI_EXTENSION]: { mimeTypes: uiMimeTypes },
    };
  }
  return {
    capabilities,
    resources: {
      async list() {
        return input.resources.map(toListedResource);
      },
      async read(uri, context) {
        const resource = byUri.get(uri);
        if (resource === undefined) return undefined;
        try {
          const result = await resource.read({
            auth: input.auth,
            signal: context.signal,
            uri,
          });
          if (result === undefined) return undefined;
          return toReadResourceContent(resource, result);
        } catch (error) {
          if (error instanceof ProtocolError || error instanceof ResourceNotFoundError) {
            throw error;
          }
          const errorId = logError(log, "MCP resource read failed", error);
          throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            `The server could not read this resource. (errorId: ${errorId})`,
          );
        }
      },
    },
  };
}

function collectUiMimeTypes(resources: readonly NormalizedMcpResource[]): readonly string[] {
  const seen = new Set<string>();
  const mimeTypes: string[] = [];
  for (const resource of resources) {
    if (!resource.uri.toLowerCase().startsWith(UI_URI_PREFIX)) continue;
    const mimeType = resource.mimeType ?? MCP_APP_MIME_TYPE;
    if (seen.has(mimeType)) continue;
    seen.add(mimeType);
    mimeTypes.push(mimeType);
  }
  return mimeTypes;
}

function toListedResource(resource: NormalizedMcpResource): McpListedResource {
  const listed: { -readonly [K in keyof McpListedResource]: McpListedResource[K] } = {
    name: resource.name,
    uri: resource.uri,
  };
  if (resource.description !== undefined) listed.description = resource.description;
  if (resource._meta !== undefined) listed._meta = { ...resource._meta };
  if (resource.mimeType !== undefined) listed.mimeType = resource.mimeType;
  return listed;
}

function toReadResourceContent(
  resource: NormalizedMcpResource,
  value: string | Uint8Array | McpResourceContent,
): McpReadResourceContent {
  if (typeof value === "string") {
    return buildTextResourceContent(resource.uri, value, resource.mimeType, resource._meta);
  }
  if (value instanceof Uint8Array) {
    return buildBlobResourceContent(resource.uri, value, resource.mimeType, resource._meta);
  }
  if (typeof value !== "object" || value === null) {
    throw new TypeError(`Resource "${resource.uri}" returned an invalid content value.`);
  }
  const mimeType = value.mimeType ?? resource.mimeType;
  const meta = value._meta !== undefined ? parseJsonObject(value._meta) : resource._meta;
  if ("text" in value && typeof value.text === "string") {
    return buildTextResourceContent(resource.uri, value.text, mimeType, meta);
  }
  if ("bytes" in value && value.bytes instanceof Uint8Array) {
    return buildBlobResourceContent(resource.uri, value.bytes, mimeType, meta);
  }
  throw new TypeError(`Resource "${resource.uri}" must return text or bytes.`);
}

function buildTextResourceContent(
  uri: string,
  text: string,
  mimeType: string | undefined,
  meta: JsonObject | undefined,
): McpReadResourceContent {
  const content: {
    _meta?: Record<string, unknown>;
    mimeType?: string;
    text: string;
    uri: string;
  } = { text, uri };
  if (mimeType !== undefined) content.mimeType = mimeType;
  if (meta !== undefined) content._meta = { ...meta };
  return content;
}

function buildBlobResourceContent(
  uri: string,
  bytes: Uint8Array,
  mimeType: string | undefined,
  meta: JsonObject | undefined,
): McpReadResourceContent {
  const content: {
    _meta?: Record<string, unknown>;
    blob: string;
    mimeType?: string;
    uri: string;
  } = { blob: Buffer.from(bytes).toString("base64"), uri };
  if (mimeType !== undefined) content.mimeType = mimeType;
  if (meta !== undefined) content._meta = { ...meta };
  return content;
}
