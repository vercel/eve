import type {
  MessageContent,
  MessageFilePart,
  MessagePart,
  MessageTextPart,
} from "#shared/message-content.js";

import { readLimitedBytes } from "#attachments/limited-read.js";
import type { LinearFetch } from "#channels/linear/api.js";
import { resolveLinearAccessToken, type LinearChannelCredentials } from "#channels/linear/auth.js";
import { DEFAULT_UPLOAD_POLICY } from "#channel/upload-policy.js";
import { mapConcurrent } from "#shared/map-concurrent.js";

const LINEAR_UPLOAD_ORIGIN = "https://uploads.linear.app";
const LINEAR_UPLOAD_CONCURRENCY = 8;
const WHITESPACE = /\s/y;

interface LinearUploadReference {
  readonly end: number;
  readonly image: boolean;
  readonly label: string;
  readonly start: number;
  readonly url: URL;
}

export function extractLinearUploadReferences(markdown: string): readonly LinearUploadReference[] {
  const references: LinearUploadReference[] = [];
  const labelStop = createCursor(markdown, isLabelStop);
  const scanDestination = createDestinationScanner(markdown);
  let index = 0;
  for (let open = markdown.indexOf("[", index); open !== -1; open = markdown.indexOf("[", index)) {
    const labelEnd = labelStop(open + 1);
    const link = markdown[labelEnd] === "]" ? scanDestination(labelEnd + 1) : null;
    if (link === null) {
      index = labelEnd;
      continue;
    }

    const image = markdown[open - 1] === "!";
    index = link.end;
    const url = parseLinearUploadUrl(link.href);
    if (url === null) continue;

    references.push({
      end: link.end,
      image,
      label: markdown.slice(open + 1, labelEnd),
      start: image ? open - 1 : open,
      url,
    });
  }
  return references;
}

export async function attachLinearInboundUploads(input: {
  readonly content: MessageContent;
  readonly credentials?: LinearChannelCredentials;
  readonly fetch?: LinearFetch;
}): Promise<MessageContent> {
  if (typeof input.content !== "string") return input.content;

  const references = extractLinearUploadReferences(input.content);
  if (references.length === 0) return input.content;

  let token: string;
  try {
    token = await resolveLinearAccessToken(input.credentials?.accessToken);
  } catch {
    return input.content;
  }

  const fetchUpload = input.fetch ?? fetch;
  const files = await mapConcurrent(
    references,
    (reference) => fetchLinearUpload(reference, token, fetchUpload),
    LINEAR_UPLOAD_CONCURRENCY,
  );

  return buildLinearUploadContent(input.content, references, files);
}

function parseLinearUploadUrl(href: string): URL | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.origin !== LINEAR_UPLOAD_ORIGIN || url.username !== "" || url.password !== "") {
    return null;
  }
  return url;
}

async function fetchLinearUpload(
  reference: LinearUploadReference,
  token: string,
  fetchUpload: LinearFetch,
): Promise<MessageFilePart | null> {
  if (parseLinearUploadUrl(reference.url.href) === null) return null;

  try {
    const response = await fetchUpload(reference.url.href, {
      credentials: "omit",
      headers: {
        accept: reference.image ? "image/*" : "*/*",
        authorization: `Bearer ${token}`,
      },
      redirect: "manual",
    });
    if (!response.ok) return null;

    const mediaType = readMediaType(response.headers.get("content-type"), reference.image);
    if (mediaType === null) return null;

    const file: MessageFilePart = {
      data: await readLimitedBytes(response, DEFAULT_UPLOAD_POLICY.maxBytes, "linear"),
      mediaType,
      type: "file",
    };
    return !reference.image && reference.label.length > 0
      ? { ...file, filename: reference.label }
      : file;
  } catch {
    return null;
  }
}

function readMediaType(contentType: string | null, image: boolean): string | null {
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (image) {
    return mediaType?.startsWith("image/") === true && mediaType.length > "image/".length
      ? mediaType
      : null;
  }
  if (mediaType === "text/html") return null;
  return mediaType === undefined || mediaType.length === 0 ? "application/octet-stream" : mediaType;
}

function buildLinearUploadContent(
  markdown: string,
  references: readonly LinearUploadReference[],
  files: readonly (MessageFilePart | null)[],
): MessagePart[] {
  let cursor = 0;
  let text = "";
  const attached: (MessageFilePart | MessageTextPart)[] = [];

  for (const [index, reference] of references.entries()) {
    text += markdown.slice(cursor, reference.start);
    text += reference.label;
    cursor = reference.end;
    attached.push(
      files[index] ?? {
        text: `Attachment ${reference.label || "file"} could not be retrieved.`,
        type: "text",
      },
    );
  }
  text += markdown.slice(cursor);

  if (text.trim().length === 0) return attached;
  const textPart: MessageTextPart = { text, type: "text" };
  return [textPart, ...attached];
}

type CharClass = (text: string, index: number) => boolean;
function createCursor(text: string, stop: CharClass): (from: number) => number {
  let scannedFrom = 0;
  let found = -1;
  return (from) => {
    const clamped = Math.min(from, text.length);
    if (clamped >= scannedFrom && clamped <= found) return found;
    let index = clamped;
    while (index < text.length && !stop(text, index)) index++;
    scannedFrom = clamped;
    found = index;
    return index;
  };
}

function createDestinationScanner(text: string) {
  const wsAfterParen = createCursor(text, isNonWhitespace);
  const angleStop = createCursor(text, isAngleStop);
  const bareHrefStop = createCursor(text, isBareHrefStop);
  const angleTail = createTailScanner(text);
  const bareTail = createTailScanner(text);

  return (open: number): { readonly end: number; readonly href: string } | null => {
    if (text[open] !== "(") return null;
    const start = wsAfterParen(open + 1);

    if (text[start] === "<") {
      const close = angleStop(start + 1);
      const end = text[close] === ">" && close > start + 1 ? angleTail(close + 1) : -1;
      if (end !== -1) return { end, href: text.slice(start + 1, close) };
    }

    const hrefEnd = bareHrefStop(start);
    const end = hrefEnd > start ? bareTail(hrefEnd) : -1;
    return end === -1 ? null : { end, href: text.slice(start, hrefEnd) };
  };
}

function createTailScanner(text: string): (from: number) => number {
  const wsBeforeTitle = createCursor(text, isNonWhitespace);
  const titles = new Map([
    ['"', createTitleScanner(text, '"')],
    ["'", createTitleScanner(text, "'")],
    ["(", createTitleScanner(text, ")")],
  ]);

  return (from) => {
    const start = wsBeforeTitle(from);
    const scanTitle = start > from ? titles.get(text[start] ?? "") : undefined;
    if (scanTitle !== undefined) return scanTitle(start + 1);
    return text[start] === ")" ? start + 1 : -1;
  };
}

function createTitleScanner(text: string, closer: string): (from: number) => number {
  const titleStop = createCursor(
    text,
    (text, index) => text[index] === closer || isLineBreak(text, index),
  );
  const wsAfterTitle = createCursor(text, isNonWhitespace);
  return (from) => {
    const close = titleStop(from);
    if (text[close] !== closer) return -1;
    const end = wsAfterTitle(close + 1);
    return text[end] === ")" ? end + 1 : -1;
  };
}

function isWhitespace(text: string, index: number): boolean {
  WHITESPACE.lastIndex = index;
  return WHITESPACE.test(text);
}

function isLineBreak(text: string, index: number): boolean {
  return text[index] === "\r" || text[index] === "\n";
}

const isNonWhitespace: CharClass = (text, index) => !isWhitespace(text, index);
const isLabelStop: CharClass = (text, index) => text[index] === "]" || isLineBreak(text, index);
const isAngleStop: CharClass = (text, index) => text[index] === ">" || isLineBreak(text, index);
const isBareHrefStop: CharClass = (text, index) => text[index] === ")" || isWhitespace(text, index);
