import { isNonEmptyString, isObject } from "#shared/guards.js";
import { validateWebSearchSelection, type WebSearchSelection } from "#shared/web-search.js";

const WEB_SEARCH_EXA_TYPES = ["auto", "fast", "instant"] as const;

/** Search mode supported by AI Gateway's Exa Search tool. */
export type WebSearchExaType = (typeof WEB_SEARCH_EXA_TYPES)[number];

const WEB_SEARCH_EXA_CATEGORIES = [
  "company",
  "people",
  "research paper",
  "news",
  "personal site",
  "financial report",
] as const;

/** Content category filter supported by AI Gateway's Exa Search tool. */
export type WebSearchExaCategory = (typeof WEB_SEARCH_EXA_CATEGORIES)[number];

const WEB_SEARCH_EXA_TEXT_SECTIONS = [
  "header",
  "navigation",
  "banner",
  "body",
  "sidebar",
  "footer",
  "metadata",
] as const;

/** Semantic page section accepted by Exa text inclusion and exclusion filters. */
export type WebSearchExaTextSection = (typeof WEB_SEARCH_EXA_TEXT_SECTIONS)[number];

const WEB_SEARCH_EXA_TEXT_VERBOSITIES = ["compact", "standard", "full"] as const;

/** Rendering verbosity accepted by Exa page text extraction. */
export type WebSearchExaTextVerbosity = (typeof WEB_SEARCH_EXA_TEXT_VERBOSITIES)[number];

/** Full-page text extraction options for AI Gateway's Exa Search tool. */
export interface WebSearchExaTextOptions {
  /** Maximum characters of text to return per result. */
  readonly maxCharacters?: number;
  /** Preserve lightweight HTML tags in returned text. */
  readonly includeHtmlTags?: boolean;
  /** Controls how much surrounding page context is included. */
  readonly verbosity?: WebSearchExaTextVerbosity;
  /** Only include content from these semantic page sections. */
  readonly includeSections?: readonly WebSearchExaTextSection[];
  /** Exclude content from these semantic page sections. */
  readonly excludeSections?: readonly WebSearchExaTextSection[];
}

/** Query-focused highlight extraction options for AI Gateway's Exa Search tool. */
export interface WebSearchExaHighlightsOptions {
  /** Custom query to guide which highlights Exa selects. */
  readonly query?: string;
  /** Maximum total highlight characters to return per result. */
  readonly maxCharacters?: number;
}

/** Extra link extraction options for AI Gateway's Exa Search tool. */
export interface WebSearchExaExtrasOptions {
  /** Number of page URLs to extract per result. */
  readonly links?: number;
  /** Number of image URLs to extract per result. */
  readonly imageLinks?: number;
}

/** Content extraction and freshness options for AI Gateway's Exa Search tool. */
export interface WebSearchExaContentsOptions {
  /** Extract full page text as markdown, or configure text extraction limits and sections. */
  readonly text?: boolean | WebSearchExaTextOptions;
  /** Extract query-relevant highlights, or configure highlight query and length. */
  readonly highlights?: boolean | WebSearchExaHighlightsOptions;
  /** Maximum age of cached content in hours (`0` always livecrawls, `-1` uses cache only). */
  readonly maxAgeHours?: number;
  /** Livecrawl timeout in milliseconds. */
  readonly livecrawlTimeout?: number;
  /** Number of subpages to crawl per result. */
  readonly subpages?: number;
  /** Keyword or keywords prioritizing which subpages to crawl. */
  readonly subpageTarget?: string | readonly string[];
  /** Extract page links or image URLs from each result. */
  readonly extras?: WebSearchExaExtrasOptions;
}

/**
 * Exa Search options forwarded to AI Gateway's `exaSearch` tool.
 *
 * When omitted, eve defaults to `{ numResults: 10, contents: { highlights: { maxCharacters: 1000 } } }`.
 * Providing `contents` replaces eve's default `contents`; providing `numResults` replaces the default `10`.
 */
export interface WebSearchExaOptions {
  /** Default search mode (`"auto"`, `"fast"`, or `"instant"`). */
  readonly type?: WebSearchExaType;
  /** Maximum number of results to return (`1`–`100`, default `10`). */
  readonly numResults?: number;
  /** Optional content category filter. */
  readonly category?: WebSearchExaCategory;
  /** Two-letter ISO 3166-1 country code for location-aware search (for example `"US"`). */
  readonly userLocation?: string;
  /** Restrict search results to these domains (up to `1200`). */
  readonly includeDomains?: readonly string[];
  /** Exclude search results from these domains (up to `1200`). */
  readonly excludeDomains?: readonly string[];
  /** Only return results published after this ISO 8601 date. */
  readonly startPublishedDate?: string;
  /** Only return results published before this ISO 8601 date. */
  readonly endPublishedDate?: string;
  /** Extracted page content and freshness controls. */
  readonly contents?: WebSearchExaContentsOptions;
}

/** Per-provider options forwarded to the matching search backend when it runs. */
export interface WebSearchProviderOptions {
  /** Exa Search options forwarded to AI Gateway when `provider` or `fallback` is `"exa"`. */
  readonly exa?: WebSearchExaOptions;
}

const EXA_OPTION_KEYS = new Set([
  "category",
  "contents",
  "endPublishedDate",
  "excludeDomains",
  "includeDomains",
  "numResults",
  "startPublishedDate",
  "type",
  "userLocation",
]);

const EXA_CONTENTS_KEYS = new Set([
  "extras",
  "highlights",
  "livecrawlTimeout",
  "maxAgeHours",
  "subpages",
  "subpageTarget",
  "text",
]);

const EXA_TEXT_KEYS = new Set([
  "excludeSections",
  "includeHtmlTags",
  "includeSections",
  "maxCharacters",
  "verbosity",
]);

const EXA_HIGHLIGHTS_KEYS = new Set(["maxCharacters", "query"]);
const EXA_EXTRAS_KEYS = new Set(["imageLinks", "links"]);

function readOneOf<const T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  message: string,
): T {
  if (typeof value !== "string") {
    throw new Error(`${message} Expected "${field}" to be a string, got ${typeof value}.`);
  }
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${message} Expected "${field}" to be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  message: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`${message} Unknown key "${prefix}${key}".`);
    }
  }
}

function readInteger(
  value: unknown,
  field: string,
  message: string,
  bounds: { readonly max?: number; readonly min: number },
): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`${message} Expected "${field}" to be an integer.`);
  }
  if (value < bounds.min || (bounds.max !== undefined && value > bounds.max)) {
    const range =
      bounds.max !== undefined
        ? `between ${bounds.min} and ${bounds.max}`
        : `at least ${bounds.min}`;
    throw new Error(`${message} Expected "${field}" to be ${range}, got ${value}.`);
  }
  return value;
}

function readBoolean(value: unknown, field: string, message: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${message} Expected "${field}" to be a boolean.`);
  }
  return value;
}

function readNonEmptyStringField(value: unknown, field: string, message: string): string {
  if (!isNonEmptyString(value)) {
    throw new Error(`${message} Expected "${field}" to be a non-empty string.`);
  }
  return value;
}

function readStringArray(
  value: unknown,
  field: string,
  message: string,
  maxItems?: number,
): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${message} Expected "${field}" to be an array of non-empty strings.`);
  }
  if (maxItems !== undefined && value.length > maxItems) {
    throw new Error(`${message} Expected "${field}" to have at most ${maxItems} items.`);
  }
  const items: string[] = [];
  for (const entry of value) {
    if (!isNonEmptyString(entry)) {
      throw new Error(`${message} Expected "${field}" entries to be non-empty strings.`);
    }
    items.push(entry);
  }
  return items;
}

function readSectionArray(
  value: unknown,
  field: string,
  message: string,
): readonly WebSearchExaTextSection[] {
  if (!Array.isArray(value)) {
    throw new Error(`${message} Expected "${field}" to be an array.`);
  }
  return value.map((entry) => readOneOf(entry, WEB_SEARCH_EXA_TEXT_SECTIONS, field, message));
}

function validateExaTextOptions(
  value: unknown,
  message: string,
): boolean | WebSearchExaTextOptions {
  if (typeof value === "boolean") return value;
  if (!isObject(value)) {
    throw new Error(
      `${message} Expected "providerOptions.exa.contents.text" to be a boolean or an object.`,
    );
  }
  assertAllowedKeys(value, EXA_TEXT_KEYS, "providerOptions.exa.contents.text.", message);
  const result: {
    excludeSections?: readonly WebSearchExaTextSection[];
    includeHtmlTags?: boolean;
    includeSections?: readonly WebSearchExaTextSection[];
    maxCharacters?: number;
    verbosity?: WebSearchExaTextVerbosity;
  } = {};
  if (value.maxCharacters !== undefined) {
    result.maxCharacters = readInteger(
      value.maxCharacters,
      "providerOptions.exa.contents.text.maxCharacters",
      message,
      { min: 1 },
    );
  }
  if (value.includeHtmlTags !== undefined) {
    result.includeHtmlTags = readBoolean(
      value.includeHtmlTags,
      "providerOptions.exa.contents.text.includeHtmlTags",
      message,
    );
  }
  if (value.verbosity !== undefined) {
    result.verbosity = readOneOf(
      value.verbosity,
      WEB_SEARCH_EXA_TEXT_VERBOSITIES,
      "providerOptions.exa.contents.text.verbosity",
      message,
    );
  }
  if (value.includeSections !== undefined) {
    result.includeSections = readSectionArray(
      value.includeSections,
      "providerOptions.exa.contents.text.includeSections",
      message,
    );
  }
  if (value.excludeSections !== undefined) {
    result.excludeSections = readSectionArray(
      value.excludeSections,
      "providerOptions.exa.contents.text.excludeSections",
      message,
    );
  }
  return result;
}

function validateExaHighlightsOptions(
  value: unknown,
  message: string,
): boolean | WebSearchExaHighlightsOptions {
  if (typeof value === "boolean") return value;
  if (!isObject(value)) {
    throw new Error(
      `${message} Expected "providerOptions.exa.contents.highlights" to be a boolean or an object.`,
    );
  }
  assertAllowedKeys(
    value,
    EXA_HIGHLIGHTS_KEYS,
    "providerOptions.exa.contents.highlights.",
    message,
  );
  const result: { maxCharacters?: number; query?: string } = {};
  if (value.query !== undefined) {
    result.query = readNonEmptyStringField(
      value.query,
      "providerOptions.exa.contents.highlights.query",
      message,
    );
  }
  if (value.maxCharacters !== undefined) {
    result.maxCharacters = readInteger(
      value.maxCharacters,
      "providerOptions.exa.contents.highlights.maxCharacters",
      message,
      { min: 1 },
    );
  }
  return result;
}

function validateExaExtrasOptions(value: unknown, message: string): WebSearchExaExtrasOptions {
  if (!isObject(value)) {
    throw new Error(`${message} Expected "providerOptions.exa.contents.extras" to be an object.`);
  }
  assertAllowedKeys(value, EXA_EXTRAS_KEYS, "providerOptions.exa.contents.extras.", message);
  const result: { imageLinks?: number; links?: number } = {};
  if (value.links !== undefined) {
    result.links = readInteger(value.links, "providerOptions.exa.contents.extras.links", message, {
      min: 0,
    });
  }
  if (value.imageLinks !== undefined) {
    result.imageLinks = readInteger(
      value.imageLinks,
      "providerOptions.exa.contents.extras.imageLinks",
      message,
      {
        min: 0,
      },
    );
  }
  return result;
}

function validateExaContentsOptions(value: unknown, message: string): WebSearchExaContentsOptions {
  if (!isObject(value)) {
    throw new Error(`${message} Expected "providerOptions.exa.contents" to be an object.`);
  }
  assertAllowedKeys(value, EXA_CONTENTS_KEYS, "providerOptions.exa.contents.", message);
  const result: {
    extras?: WebSearchExaExtrasOptions;
    highlights?: boolean | WebSearchExaHighlightsOptions;
    livecrawlTimeout?: number;
    maxAgeHours?: number;
    subpages?: number;
    subpageTarget?: string | readonly string[];
    text?: boolean | WebSearchExaTextOptions;
  } = {};
  if (value.text !== undefined) {
    result.text = validateExaTextOptions(value.text, message);
  }
  if (value.highlights !== undefined) {
    result.highlights = validateExaHighlightsOptions(value.highlights, message);
  }
  if (value.maxAgeHours !== undefined) {
    result.maxAgeHours = readInteger(
      value.maxAgeHours,
      "providerOptions.exa.contents.maxAgeHours",
      message,
      {
        min: -1,
      },
    );
  }
  if (value.livecrawlTimeout !== undefined) {
    result.livecrawlTimeout = readInteger(
      value.livecrawlTimeout,
      "providerOptions.exa.contents.livecrawlTimeout",
      message,
      { min: 0 },
    );
  }
  if (value.subpages !== undefined) {
    result.subpages = readInteger(
      value.subpages,
      "providerOptions.exa.contents.subpages",
      message,
      { min: 0 },
    );
  }
  if (value.subpageTarget !== undefined) {
    if (typeof value.subpageTarget === "string") {
      result.subpageTarget = readNonEmptyStringField(
        value.subpageTarget,
        "providerOptions.exa.contents.subpageTarget",
        message,
      );
    } else if (Array.isArray(value.subpageTarget)) {
      result.subpageTarget = readStringArray(
        value.subpageTarget,
        "providerOptions.exa.contents.subpageTarget",
        message,
      );
    } else {
      throw new Error(
        `${message} Expected "providerOptions.exa.contents.subpageTarget" to be a non-empty string or an array of non-empty strings.`,
      );
    }
  }
  if (value.extras !== undefined) {
    result.extras = validateExaExtrasOptions(value.extras, message);
  }
  return result;
}

export function validateWebSearchExaOptions(
  value: unknown,
  message: string,
): WebSearchExaOptions | undefined {
  if (!isObject(value)) {
    throw new Error(`${message} Expected "providerOptions.exa" to be an object.`);
  }
  assertAllowedKeys(value, EXA_OPTION_KEYS, "providerOptions.exa.", message);
  const result: {
    category?: WebSearchExaCategory;
    contents?: WebSearchExaContentsOptions;
    endPublishedDate?: string;
    excludeDomains?: readonly string[];
    includeDomains?: readonly string[];
    numResults?: number;
    startPublishedDate?: string;
    type?: WebSearchExaType;
    userLocation?: string;
  } = {};
  if (value.type !== undefined) {
    result.type = readOneOf(value.type, WEB_SEARCH_EXA_TYPES, "providerOptions.exa.type", message);
  }
  if (value.numResults !== undefined) {
    result.numResults = readInteger(value.numResults, "providerOptions.exa.numResults", message, {
      max: 100,
      min: 1,
    });
  }
  if (value.category !== undefined) {
    result.category = readOneOf(
      value.category,
      WEB_SEARCH_EXA_CATEGORIES,
      "providerOptions.exa.category",
      message,
    );
  }
  if (value.userLocation !== undefined) {
    if (typeof value.userLocation !== "string" || !/^[A-Za-z]{2}$/.test(value.userLocation)) {
      throw new Error(
        `${message} Expected "providerOptions.exa.userLocation" to be a 2-letter ISO country code (for example "US").`,
      );
    }
    result.userLocation = value.userLocation;
  }
  if (value.includeDomains !== undefined) {
    result.includeDomains = readStringArray(
      value.includeDomains,
      "providerOptions.exa.includeDomains",
      message,
      1200,
    );
  }
  if (value.excludeDomains !== undefined) {
    result.excludeDomains = readStringArray(
      value.excludeDomains,
      "providerOptions.exa.excludeDomains",
      message,
      1200,
    );
  }
  if (value.startPublishedDate !== undefined) {
    result.startPublishedDate = readNonEmptyStringField(
      value.startPublishedDate,
      "providerOptions.exa.startPublishedDate",
      message,
    );
  }
  if (value.endPublishedDate !== undefined) {
    result.endPublishedDate = readNonEmptyStringField(
      value.endPublishedDate,
      "providerOptions.exa.endPublishedDate",
      message,
    );
  }
  if (value.contents !== undefined) {
    result.contents = validateExaContentsOptions(value.contents, message);
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

export function validateWebSearchProviderOptions(
  value: unknown,
  selection: Pick<WebSearchSelection, "fallback" | "provider">,
  message: string,
): WebSearchProviderOptions | undefined {
  if (!isObject(value)) {
    throw new Error(`${message} Expected "providerOptions" to be an object.`);
  }
  for (const key of Object.keys(value)) {
    if (key !== "exa") {
      throw new Error(`${message} Unknown key "providerOptions.${key}".`);
    }
  }
  if (value.exa === undefined) return undefined;
  if (selection.provider !== "exa" && selection.fallback !== "exa") {
    throw new Error(
      `${message} "providerOptions.exa" applies only when "provider" or "fallback" is "exa".`,
    );
  }
  const exa = validateWebSearchExaOptions(value.exa, message);
  return exa !== undefined ? { exa } : undefined;
}

export function validateWebSearchSelectionWithOptions(
  value: unknown,
  message: string,
): WebSearchSelection {
  const selection = validateWebSearchSelection(value, message);
  if (selection.providerOptions === undefined) return selection;
  const providerOptions = validateWebSearchProviderOptions(
    selection.providerOptions,
    selection,
    message,
  );
  return {
    ...(selection.fallback !== undefined && { fallback: selection.fallback }),
    provider: selection.provider,
    ...(providerOptions !== undefined && { providerOptions }),
  };
}
