import type { MessageContent, MessageFilePart, MessageTextPart } from "#shared/message-content.js";

import type { FetchFileResult } from "#channel/adapter.js";
import { EveAttachmentError } from "#attachments/errors.js";
import { maxBytesOf, overLimit, readLimitedBytes } from "#attachments/limited-read.js";
import {
  resolveTeamsAccessToken,
  type TeamsApiOptions,
  type TeamsAttachment,
} from "#channels/teams/api.js";
import { createLogger } from "#context/logging.js";
import {
  REDIRECT_STATUSES,
  requestPublicDestination,
  ResponseTooLargeError,
  UnsafeDestinationError,
} from "#execution/public-destination.js";
import {
  evaluateFilePart,
  formatUploadPolicyViolation,
  isUploadsDisabled,
  mergeUploadPolicy,
  type UploadPolicy,
  type UploadPolicyInput,
} from "#channel/upload-policy.js";
import { isObject } from "#shared/guards.js";
import { isBlockedDestinationHost } from "#shared/network-address.js";

const log = /*#__PURE__*/ createLogger("teams.attachments");

const BOT_CONNECTOR_HOSTS = new Set([
  "smba.trafficmanager.net",
  "smba.infra.gcc.teams.microsoft.com",
  "smba.infra.gov.teams.microsoft.us",
  "smba.infra.dod.teams.microsoft.us",
]);
const SHAREPOINT_HOST_SUFFIXES = [".sharepoint.com", ".sharepoint.us"];
const FILE_TYPE_MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  ["csv", "text/csv"],
  ["doc", "application/msword"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["gif", "image/gif"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["json", "application/json"],
  ["md", "text/markdown"],
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["ppt", "application/vnd.ms-powerpoint"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ["txt", "text/plain"],
  ["webp", "image/webp"],
  ["xls", "application/vnd.ms-excel"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
]);
const GENERIC_MEDIA_TYPES = new Set(["application/octet-stream", "image/*"]);
const MAX_FILE_REDIRECTS = 5;
const FILE_FETCH_TIMEOUT_MS = 30_000;

/** File handling options for the native Teams channel. */
export interface TeamsFilesConfig {
  /**
   * Hosts whose file URLs may be fetched besides Microsoft's Bot Connector and
   * SharePoint hosts, which are always allowed, or `"*"` for any host.
   */
  readonly allowedHosts?: readonly string[] | "*";
  /** Set to `false` to drop inbound attachments. On by default. */
  readonly enabled?: boolean;
  /** Size and type limits applied to accepted attachments. */
  readonly uploadPolicy?: UploadPolicyInput;
}

/** Normalized file handling policy used by the Teams channel. */
export interface TeamsFilesPolicy {
  readonly allowedHosts: readonly string[] | "*";
  readonly enabled: boolean;
  readonly uploadPolicy: UploadPolicy;
}

export function normalizeTeamsFilesPolicy(config: TeamsFilesConfig | undefined): TeamsFilesPolicy {
  return {
    allowedHosts: config?.allowedHosts ?? [],
    enabled: config?.enabled !== false,
    uploadPolicy: mergeUploadPolicy(config?.uploadPolicy),
  };
}

export function collectTeamsFileParts(
  attachments: readonly TeamsAttachment[],
  policy: TeamsFilesPolicy,
): MessageFilePart[] {
  if (!policy.enabled || isUploadsDisabled(policy.uploadPolicy)) return [];

  const parts: MessageFilePart[] = [];
  for (const attachment of attachments) {
    const part = toTeamsFilePart(attachment, parts.length, policy);
    if (part === null) continue;
    const normalized = part.mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!GENERIC_MEDIA_TYPES.has(normalized)) {
      const violation = evaluateFilePart(part, policy.uploadPolicy);
      if (violation !== null) {
        log.warn(`dropped Teams attachment — ${formatUploadPolicyViolation(violation)}`, {
          name: attachment.name,
        });
        continue;
      }
    }
    parts.push(part);
  }
  return parts;
}

export function buildTeamsTurnMessage(
  text: string,
  fileParts: readonly MessageFilePart[],
): MessageContent {
  if (fileParts.length === 0) return text;
  const trimmed = text.trim();
  if (trimmed.length === 0) return [...fileParts];
  const textPart: MessageTextPart = { type: "text", text };
  return [textPart, ...fileParts];
}

export function createTeamsFetchFile(
  policy: TeamsFilesPolicy,
  api: TeamsApiOptions = {},
): (url: string) => Promise<FetchFileResult | null> {
  return async (url) => {
    if (!policy.enabled || !isAllowedUrl(url, policy.allowedHosts)) return null;
    const maxBytes = maxBytesOf(policy.uploadPolicy);
    const { response, finalUrl } = await fetchTeamsFile(url, policy.allowedHosts, api, maxBytes);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw attachmentError(
        `Teams file fetch returned HTTP ${response.status} for host ${finalUrl.hostname}.`,
      );
    }
    return {
      bytes: await readLimitedBytes(response, maxBytes, "teams"),
      mediaType: normalizeFetchedMediaType(response.headers.get("content-type")),
    };
  };
}

async function fetchTeamsFile(
  url: string,
  allowedHosts: readonly string[] | "*",
  api: TeamsApiOptions,
  maxBytes: number,
): Promise<{ readonly finalUrl: URL; readonly response: Response }> {
  const signal = AbortSignal.timeout(FILE_FETCH_TIMEOUT_MS);
  let currentUrl = new URL(url);
  let connectorToken: string | undefined;

  for (let redirectCount = 0; redirectCount <= MAX_FILE_REDIRECTS; redirectCount += 1) {
    const isBotConnectorUrl =
      currentUrl.port === "" && BOT_CONNECTOR_HOSTS.has(currentUrl.hostname);
    const headers: Record<string, string> = {};
    if (isBotConnectorUrl) {
      connectorToken ??= await resolveTeamsAccessToken(api);
      headers.authorization = `Bearer ${connectorToken}`;
    }
    const response = await requestTeamsUrl(currentUrl, headers, api.fetch, maxBytes, signal);
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { finalUrl: currentUrl, response };
    }
    await response.body?.cancel().catch(() => {});
    if (redirectCount === MAX_FILE_REDIRECTS) {
      throw attachmentError(`Teams file fetch exceeded ${MAX_FILE_REDIRECTS} redirects.`);
    }
    const location = response.headers.get("location");
    if (location === null) {
      throw attachmentError(
        `Teams file fetch redirect from host ${currentUrl.hostname} had no location.`,
      );
    }
    const nextUrl = URL.parse(location, currentUrl);
    if (nextUrl === null) {
      throw attachmentError(
        `Teams file fetch redirect from host ${currentUrl.hostname} had an invalid location.`,
      );
    }
    if (!isAllowedUrl(nextUrl.href, allowedHosts)) {
      throw attachmentError(
        `Teams file fetch redirect to host ${nextUrl.hostname} is not allowed.`,
      );
    }
    currentUrl = nextUrl;
  }

  throw attachmentError(`Teams file fetch exceeded ${MAX_FILE_REDIRECTS} redirects.`);
}

async function requestTeamsUrl(
  url: URL,
  headers: Readonly<Record<string, string>>,
  customFetch: TeamsApiOptions["fetch"],
  maxBytes: number,
  signal: AbortSignal,
): Promise<Response> {
  if (customFetch !== undefined) {
    return await customFetch(url, {
      headers: new Headers(headers),
      redirect: "manual",
      signal,
    });
  }
  try {
    return await requestPublicDestination(
      url,
      { allowLoopback: false },
      {
        headers,
        maxResponseSize: maxBytes,
        redirect: "manual",
        signal,
      },
    );
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      throw overLimit(maxBytes, "teams");
    }
    if (error instanceof UnsafeDestinationError) {
      throw attachmentError(`Teams file fetch target host ${url.hostname} is not allowed.`);
    }
    throw error;
  }
}

function attachmentError(message: string): EveAttachmentError {
  return new EveAttachmentError({ adapterKind: "teams", kind: "resolver-threw", message });
}

function toTeamsFilePart(
  attachment: TeamsAttachment,
  index: number,
  policy: TeamsFilesPolicy,
): MessageFilePart | null {
  const url = readAttachmentUrl(attachment);
  if (!url || !isAllowedUrl(url, policy.allowedHosts)) return null;

  return {
    data: new URL(url),
    filename: attachment.name ?? `teams-attachment-${index}`,
    mediaType: inferMediaType(attachment),
    type: "file",
  };
}

function readAttachmentUrl(attachment: TeamsAttachment): string | null {
  if (
    attachment.contentType === "application/vnd.microsoft.teams.file.download.info" &&
    isObject(attachment.content) &&
    typeof attachment.content.downloadUrl === "string"
  ) {
    return attachment.content.downloadUrl;
  }
  if (
    attachment.contentUrl &&
    !attachment.contentType.startsWith("application/vnd.microsoft.card.")
  ) {
    return attachment.contentUrl;
  }
  return null;
}

function normalizeFetchedMediaType(header: string | null): string | undefined {
  if (header === null) return undefined;
  const normalized = header.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized.length === 0 || GENERIC_MEDIA_TYPES.has(normalized)) return undefined;
  return header;
}

function mediaTypeFromFilename(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  return FILE_TYPE_MEDIA_TYPES.get(name.slice(dot + 1).toLowerCase());
}

function inferMediaType(attachment: TeamsAttachment): string {
  if (attachment.contentType === "application/vnd.microsoft.teams.file.download.info") {
    const fileType =
      isObject(attachment.content) && typeof attachment.content.fileType === "string"
        ? attachment.content.fileType
        : undefined;
    const mediaType =
      fileType === undefined ? undefined : FILE_TYPE_MEDIA_TYPES.get(fileType.toLowerCase());
    return mediaType ?? mediaTypeFromFilename(attachment.name) ?? "application/octet-stream";
  }
  const normalized = attachment.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized.length === 0 || GENERIC_MEDIA_TYPES.has(normalized)) {
    return mediaTypeFromFilename(attachment.name) ?? "application/octet-stream";
  }
  return attachment.contentType;
}

function isAllowedUrl(url: string, allowedHosts: readonly string[] | "*"): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (isBlockedDestinationHost(parsed.hostname, { allowLoopback: false })) return false;
  if (allowedHosts === "*") return true;
  if (parsed.port === "" && isMicrosoftFileHost(parsed.hostname)) return true;
  return allowedHosts.some((host) =>
    host.includes(":") ? parsed.host === host : parsed.port === "" && parsed.hostname === host,
  );
}

function isMicrosoftFileHost(hostname: string): boolean {
  return (
    BOT_CONNECTOR_HOSTS.has(hostname) ||
    SHAREPOINT_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  );
}
