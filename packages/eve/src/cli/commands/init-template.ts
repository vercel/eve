import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

import { pathExists } from "#setup/path-exists.js";

import { CURRENT_DIRECTORY_PROJECT_NAME, moveDirectoryContents } from "./init-shared.js";

const GITHUB_HOST = "github.com";
const CODELOAD_HOST = "codeload.github.com";
const ALLOWED_DOWNLOAD_HOSTS = new Set([GITHUB_HOST, CODELOAD_HOST]);
const OFFICIAL_OWNER = "vercel";
const OFFICIAL_REPO = "eve";
const OFFICIAL_REF = "main";
const OFFICIAL_TEMPLATES_PREFIX = "apps/templates";
const OFFICIAL_TEMPLATES_URL = "https://github.com/vercel/eve/tree/main/apps/templates";

const MAX_COMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 5_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const TAR_BLOCK_SIZE = 512;

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export interface TemplateSource {
  readonly label: string;
  readonly official: boolean;
  readonly owner: string;
  readonly ref: string;
  readonly repo: string;
  readonly subpath: string;
}

export interface FetchTemplateInput {
  readonly createInPlace: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly overwriteExisting: boolean;
  readonly projectName: string;
  readonly projectPath: string;
  readonly template: string;
}

function assertSafeIdentifier(value: string, label: string): string {
  if (!SAFE_SEGMENT_RE.test(value) || value === "." || value === ".." || value.includes("..")) {
    throw new Error(`Invalid template ${label} ${JSON.stringify(value)}.`);
  }
  return value;
}

function assertSafeRef(value: string): string {
  if (
    !SAFE_REF_RE.test(value) ||
    value.includes("..") ||
    value.includes("//") ||
    value.endsWith("/")
  ) {
    throw new Error(`Invalid template git ref ${JSON.stringify(value)}.`);
  }
  return value;
}

function normalizeSubpath(raw: string): string {
  const trimmed = raw.replace(/^\/+|\/+$/g, "");
  if (trimmed.length === 0) return "";
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\\") ||
      segment.includes("\0") ||
      segment.includes(":")
    ) {
      throw new Error(`Invalid template path ${JSON.stringify(raw)}.`);
    }
  }
  return segments.join("/");
}

function splitRefSuffix(raw: string): { readonly base: string; readonly ref?: string } {
  const hashIndex = raw.indexOf("#");
  if (hashIndex === -1) return { base: raw };
  const ref = raw.slice(hashIndex + 1);
  if (ref.length === 0 || ref.includes("#")) {
    throw new Error(`Invalid template ref in ${JSON.stringify(raw)}.`);
  }
  return { base: raw.slice(0, hashIndex), ref: assertSafeRef(ref) };
}

function parseGitHubUrl(raw: string): TemplateSource {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid template URL ${JSON.stringify(raw)}.`);
  }
  if (url.protocol !== "https:" || url.hostname !== GITHUB_HOST) {
    throw new Error(
      `Unsupported template URL ${JSON.stringify(raw)}. Only https://github.com/... URLs are supported.`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("Template URLs must not contain credentials.");
  }

  const segments = url.pathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);
  if (segments.length < 2) {
    throw new Error(
      `Invalid GitHub template URL ${JSON.stringify(raw)}. Expected https://github.com/<owner>/<repo> or .../tree/<ref>/<path>.`,
    );
  }

  const owner = assertSafeIdentifier(segments[0]!, "owner");
  const repo = assertSafeIdentifier(segments[1]!.replace(/\.git$/u, ""), "repository");

  if (segments.length === 2) {
    const hashRef = url.hash.length > 1 ? assertSafeRef(url.hash.slice(1)) : "HEAD";
    return {
      label: `${owner}/${repo}`,
      official: false,
      owner,
      ref: hashRef,
      repo,
      subpath: "",
    };
  }

  if (segments[2] !== "tree" || segments.length < 4) {
    throw new Error(
      `Unsupported GitHub template URL ${JSON.stringify(raw)}. Use https://github.com/<owner>/<repo> or https://github.com/<owner>/<repo>/tree/<ref>/<path>.`,
    );
  }

  const ref = assertSafeRef(segments[3]!);
  const subpath = normalizeSubpath(segments.slice(4).join("/"));
  return {
    label: subpath.length > 0 ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`,
    official:
      owner === OFFICIAL_OWNER &&
      repo === OFFICIAL_REPO &&
      subpath.startsWith(`${OFFICIAL_TEMPLATES_PREFIX}/`),
    owner,
    ref,
    repo,
    subpath,
  };
}

export function parseTemplateSource(raw: string): TemplateSource {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Template name cannot be empty.");
  }

  if (trimmed.includes("://")) {
    return parseGitHubUrl(trimmed);
  }

  const { base, ref } = splitRefSuffix(trimmed);
  if (!base.includes("/")) {
    const slug = assertSafeIdentifier(base, "name");
    return {
      label: slug,
      official: true,
      owner: OFFICIAL_OWNER,
      ref: ref ?? OFFICIAL_REF,
      repo: OFFICIAL_REPO,
      subpath: `${OFFICIAL_TEMPLATES_PREFIX}/${slug}`,
    };
  }

  const segments = base.replace(/^\/+|\/+$/g, "").split("/");
  if (segments.length < 2) {
    throw new Error(`Invalid template reference ${JSON.stringify(raw)}.`);
  }
  const owner = assertSafeIdentifier(segments[0]!, "owner");
  const repo = assertSafeIdentifier(segments[1]!.replace(/\.git$/u, ""), "repository");
  const subpath = normalizeSubpath(segments.slice(2).join("/"));
  return {
    label: subpath.length > 0 ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`,
    official:
      owner === OFFICIAL_OWNER &&
      repo === OFFICIAL_REPO &&
      subpath.startsWith(`${OFFICIAL_TEMPLATES_PREFIX}/`),
    owner,
    ref: ref ?? "HEAD",
    repo,
    subpath,
  };
}

export function templateArchiveUrl(source: TemplateSource): string {
  const encodedRef = source.ref.split("/").map(encodeURIComponent).join("/");
  return `https://${CODELOAD_HOST}/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/tar.gz/${encodedRef}`;
}

export async function downloadGitHubTemplateTarball(
  source: TemplateSource,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const url = templateArchiveUrl(source);
  const response = await fetchImpl(url, {
    headers: {
      accept: "application/gzip",
      "user-agent": "eve-cli",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });

  if (response.url) {
    const finalUrl = new URL(response.url);
    if (finalUrl.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(finalUrl.hostname)) {
      throw new Error(`Template download redirected to disallowed host "${finalUrl.hostname}".`);
    }
  }

  if (response.status === 404) {
    if (source.official) {
      throw new Error(
        `Template ${JSON.stringify(source.label)} was not found. Browse available templates at ${OFFICIAL_TEMPLATES_URL}.`,
      );
    }
    throw new Error(
      `Template repository "${source.owner}/${source.repo}@${source.ref}" was not found on GitHub.`,
    );
  }
  if (!response.ok) {
    throw new Error(
      `Failed to download template "${source.label}" from GitHub (HTTP ${response.status}).`,
    );
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_COMPRESSED_BYTES) {
      throw new Error(
        `Template archive exceeds the ${MAX_COMPRESSED_BYTES / (1024 * 1024)} MiB limit.`,
      );
    }
  }

  if (response.body === null) {
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > MAX_COMPRESSED_BYTES) {
      throw new Error(
        `Template archive exceeds the ${MAX_COMPRESSED_BYTES / (1024 * 1024)} MiB limit.`,
      );
    }
    return new Uint8Array(arrayBuffer);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_COMPRESSED_BYTES) {
        await reader.cancel();
        throw new Error(
          `Template archive exceeds the ${MAX_COMPRESSED_BYTES / (1024 * 1024)} MiB limit.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function readNullTerminatedAscii(buffer: Uint8Array, start: number, length: number): string {
  let end = start;
  const limit = start + length;
  while (end < limit && buffer[end] !== 0) end += 1;
  return Buffer.from(buffer.subarray(start, end)).toString("utf8");
}

function readTarOctalOrBase256(buffer: Uint8Array, start: number, length: number): number {
  const first = buffer[start]!;
  if ((first & 0x80) !== 0) {
    let value = 0;
    for (let i = 1; i < length; i += 1) {
      value = value * 256 + buffer[start + i]!;
    }
    return value;
  }
  const raw = readNullTerminatedAscii(buffer, start, length).trim();
  if (raw.length === 0) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid tar numeric field ${JSON.stringify(raw)}.`);
  }
  return parsed;
}

function isZeroBlock(buffer: Uint8Array, offset: number): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (buffer[offset + i] !== 0) return false;
  }
  return true;
}

function parsePaxHeader(data: Uint8Array): { path?: string; size?: number } {
  const text = Buffer.from(data).toString("utf8");
  const result: { path?: string; size?: number } = {};
  let cursor = 0;
  while (cursor < text.length) {
    const space = text.indexOf(" ", cursor);
    if (space === -1) break;
    const recordLength = Number.parseInt(text.slice(cursor, space), 10);
    if (!Number.isSafeInteger(recordLength) || recordLength <= 0) break;
    const recordEnd = cursor + recordLength;
    const record = text.slice(space + 1, recordEnd).replace(/\n$/u, "");
    const eq = record.indexOf("=");
    if (eq !== -1) {
      const key = record.slice(0, eq);
      const value = record.slice(eq + 1);
      if (key === "path") result.path = value;
      if (key === "size") {
        const parsed = Number.parseInt(value, 10);
        if (Number.isSafeInteger(parsed) && parsed >= 0) result.size = parsed;
      }
    }
    cursor = recordEnd;
  }
  return result;
}

function stripArchiveRootAndSubpath(rawPath: string, subpath: string): string | undefined {
  const normalized = rawPath.replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (normalized.length === 0) return undefined;
  const slash = normalized.indexOf("/");
  if (slash === -1) return undefined;
  const insideRepo = normalized.slice(slash + 1);
  if (insideRepo.length === 0) return undefined;
  if (subpath.length === 0) return insideRepo;
  if (insideRepo === subpath) return undefined;
  const prefix = `${subpath}/`;
  if (!insideRepo.startsWith(prefix)) return undefined;
  return insideRepo.slice(prefix.length);
}

function assertSafeRelativeEntryPath(entryPath: string): string {
  if (
    entryPath.startsWith("/") ||
    entryPath.includes("\\") ||
    entryPath.includes("\0") ||
    /^[A-Za-z]:/u.test(entryPath)
  ) {
    throw new Error(`Unsafe path in template archive: ${JSON.stringify(entryPath)}.`);
  }
  const segments = entryPath.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new Error(`Unsafe path in template archive: ${JSON.stringify(entryPath)}.`);
    }
  }
  return segments.join("/");
}

export async function extractGitHubTemplateTarball(
  compressedTarball: Uint8Array,
  source: Pick<TemplateSource, "label" | "official" | "owner" | "ref" | "repo" | "subpath">,
  destination: string,
): Promise<{ readonly filesExtracted: number }> {
  const tar = gunzipSync(compressedTarball, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  const destinationRoot = resolve(destination);
  await mkdir(destinationRoot, { recursive: true });

  let offset = 0;
  let paxOverride: { path?: string; size?: number } | undefined;
  let gnuLongName: string | undefined;
  let filesExtracted = 0;
  let bytesExtracted = 0;

  while (offset + TAR_BLOCK_SIZE <= tar.byteLength) {
    if (isZeroBlock(tar, offset)) break;

    const rawName = readNullTerminatedAscii(tar, offset, 100);
    const mode = readTarOctalOrBase256(tar, offset + 100, 8);
    const headerSize = readTarOctalOrBase256(tar, offset + 124, 12);
    const typeByte = tar[offset + 156]!;
    const typeflag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const ustarPrefix = readNullTerminatedAscii(tar, offset + 345, 155);

    const size = paxOverride?.size ?? headerSize;
    const dataStart = offset + TAR_BLOCK_SIZE;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.byteLength) {
      throw new Error("Template archive is truncated.");
    }
    const content = tar.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    offset = dataStart + paddedSize;

    if (typeflag === "x") {
      paxOverride = parsePaxHeader(content);
      continue;
    }
    if (typeflag === "g") {
      continue;
    }
    if (typeflag === "L") {
      gnuLongName = Buffer.from(content).toString("utf8").replace(/\0+$/u, "");
      continue;
    }

    const fullPath =
      paxOverride?.path ??
      gnuLongName ??
      (ustarPrefix.length > 0 ? `${ustarPrefix}/${rawName}` : rawName);
    paxOverride = undefined;
    gnuLongName = undefined;

    const relativeEntry = stripArchiveRootAndSubpath(fullPath, source.subpath);
    if (relativeEntry === undefined) continue;

    const safeRelative = assertSafeRelativeEntryPath(relativeEntry);
    const targetPath = resolve(destinationRoot, safeRelative);
    if (
      !targetPath.startsWith(`${destinationRoot}/`) &&
      !targetPath.startsWith(`${destinationRoot}\\`)
    ) {
      throw new Error(`Unsafe path in template archive: ${JSON.stringify(relativeEntry)}.`);
    }

    if (typeflag === "5") {
      await mkdir(targetPath, { recursive: true });
      continue;
    }
    if (typeflag === "2" || typeflag === "1") {
      throw new Error(
        `Template archive contains unsupported link entry ${JSON.stringify(safeRelative)}.`,
      );
    }
    if (typeflag !== "0") {
      continue;
    }

    filesExtracted += 1;
    if (filesExtracted > MAX_EXTRACTED_FILES) {
      throw new Error(`Template archive exceeds the ${MAX_EXTRACTED_FILES} file limit.`);
    }
    bytesExtracted += content.byteLength;
    if (bytesExtracted > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Template archive exceeds the ${MAX_UNCOMPRESSED_BYTES / (1024 * 1024)} MiB extraction limit.`,
      );
    }

    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, content);
    if ((mode & 0o111) !== 0) {
      await chmod(targetPath, 0o755);
    }
  }

  if (filesExtracted === 0) {
    if (source.official) {
      throw new Error(
        `Template ${JSON.stringify(source.label)} was not found in ${source.owner}/${source.repo}@${source.ref}. Browse available templates at ${OFFICIAL_TEMPLATES_URL}.`,
      );
    }
    const location =
      source.subpath.length > 0
        ? `"${source.subpath}" in ${source.owner}/${source.repo}@${source.ref}`
        : `${source.owner}/${source.repo}@${source.ref}`;
    throw new Error(`No template files were found at ${location}.`);
  }

  return { filesExtracted };
}

async function setTemplatePackageName(projectRoot: string, projectName: string): Promise<void> {
  if (projectName === CURRENT_DIRECTORY_PROJECT_NAME) return;
  const manifestPath = join(projectRoot, "package.json");
  if (!(await pathExists(manifestPath))) return;
  try {
    const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || typeof parsed.name !== "string") return;
    parsed.name = projectName;
    await writeFile(manifestPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  } catch {
    return;
  }
}

export async function scaffoldTemplateProject(
  input: FetchTemplateInput,
): Promise<{ readonly projectPath: string; readonly source: TemplateSource }> {
  const source = parseTemplateSource(input.template);
  const parentPath = resolve(input.projectPath, "..");
  const populateExistingEmptyDirectory =
    !input.createInPlace &&
    (await pathExists(input.projectPath)) &&
    (await readdir(input.projectPath)).length === 0;
  if (
    !input.createInPlace &&
    (await pathExists(input.projectPath)) &&
    !populateExistingEmptyDirectory
  ) {
    throw new Error(`Cannot create project because "${input.projectPath}" already exists.`);
  }

  const tarball = await downloadGitHubTemplateTarball(source, input.fetchImpl);

  await mkdir(parentPath, { recursive: true });
  const stagingDirectory = await mkdtemp(join(parentPath, ".eve-init-"));
  try {
    const stagedProjectPath = join(stagingDirectory, "template");
    await extractGitHubTemplateTarball(tarball, source, stagedProjectPath);
    const effectiveName = input.createInPlace ? basename(input.projectPath) : input.projectName;
    await setTemplatePackageName(stagedProjectPath, effectiveName);

    if (input.createInPlace || populateExistingEmptyDirectory) {
      await moveDirectoryContents(stagedProjectPath, input.projectPath);
    } else {
      await rename(stagedProjectPath, input.projectPath);
    }
    return { projectPath: input.projectPath, source };
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}
