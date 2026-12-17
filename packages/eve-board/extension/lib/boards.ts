import type { BoardAuthorize, BoardClaimAuthorize } from "./authorize.ts";
import {
  BOARD_ID_PATTERN,
  getCached,
  isVercelBoardName,
  listTeamBoards,
  normalizeBoardName,
  setCached,
  type BoardCan,
  type BoardSettings,
  type OriginStamp,
  type ListedBoard,
  type ListedBoardsResult,
} from "./client.ts";
import { normalizeBoardRouteBase } from "./route.ts";
import { originLabelFor } from "./inbound.ts";
import type {
  BoardOrigin,
  BoardOutgoing,
  BoardPrincipal,
  BoardSessionRef,
  BoardTenant,
} from "./tenancy.ts";

export const DEFAULT_BOARD_KEY = "default";
export const DEFAULT_WATCH_CHANNEL = "eve-config/watches";

const DISCOVERY_TTL_MS = 60_000;
const WAKE_MISS_WINDOW_MS = 60_000;
const MAX_WAKE_MISS_REFRESHES = 5;
const MAX_DIRECTORY_TEAMS = 32;

export interface ResolvedBoardConfig {
  readonly key: string;
  readonly tenant?: BoardTenant;
  readonly shorthand: boolean;
  readonly id?: string;
  readonly name?: string;
  readonly ensure?: boolean;
  readonly team?: string;
  readonly url?: string;
  readonly profile?: string;
  readonly can?: BoardCan;
  readonly outgoing?: BoardOutgoing;
  readonly stamp?: OriginStamp;
  readonly watchChannel: string;
  readonly authorize?: BoardAuthorize;
  readonly authorizeClaim?: BoardClaimAuthorize;
  readonly routeBase: string;
  readonly registrationRouteBase: string;
}

export interface ResolvedBoardFallback {
  readonly team?: string;
  readonly profile?: string;
  readonly can?: BoardCan;
  readonly watchChannel: string;
  readonly authorize?: BoardAuthorize;
  readonly authorizeClaim?: BoardClaimAuthorize;
}

export interface ResolvedBoardSet {
  readonly shorthand: boolean;
  readonly routeBase: string;
  readonly byKey: ReadonlyMap<string, ResolvedBoardConfig>;
  readonly keys: readonly string[];
  readonly fallback?: ResolvedBoardFallback;
}

export interface AccessibleBoardSummary {
  readonly board: string;
  readonly id?: string;
  readonly name?: string;
  readonly default?: boolean;
  readonly visibility?: "team" | "private";
  readonly team?: string;
}

interface DirectoryEntry {
  fetchedAt: number;
  inFlight?: Promise<ListedBoardsResult>;
  listed?: ListedBoardsResult;
  wakeRefreshes: number[];
}

const directoryCache = new Map<string, DirectoryEntry>();

function hasBoardUrlEnv(): boolean {
  return Boolean(process.env.BOARD_URL?.trim());
}

export function isPinnedToBoardUrl(settings: BoardSettings): boolean {
  return settings.url !== undefined || hasBoardUrlEnv();
}

function normalizedNameKey(name: string): string {
  return normalizeBoardName(name).toLowerCase();
}

function directoryKey(team?: string): string {
  return JSON.stringify([
    team ?? null,
    process.env.BOARD_TOKEN ?? null,
    process.env.VERCEL_ORG_ID ?? null,
    process.env.VERCEL_AUTH_TOKEN ?? null,
  ]);
}

function directoryEntry(team?: string): DirectoryEntry {
  const key = directoryKey(team);
  const existing = getCached(directoryCache, key);
  if (existing !== undefined) return existing;
  const created: DirectoryEntry = { fetchedAt: 0, wakeRefreshes: [] };
  setCached(directoryCache, key, created, MAX_DIRECTORY_TEAMS);
  return created;
}

async function getDirectory(
  team?: string,
  options: { readonly fresh?: boolean; readonly throttle?: boolean } = {},
): Promise<{ readonly listed: ListedBoardsResult | undefined; readonly refreshed: boolean }> {
  const entry = directoryEntry(team);
  const now = Date.now();
  if (
    options.fresh !== true &&
    entry.listed !== undefined &&
    now - entry.fetchedAt < DISCOVERY_TTL_MS
  ) {
    return { listed: entry.listed, refreshed: false };
  }
  if (entry.inFlight === undefined) {
    if (options.throttle === true) {
      entry.wakeRefreshes = entry.wakeRefreshes.filter(
        (timestamp) => now - timestamp < WAKE_MISS_WINDOW_MS,
      );
      if (entry.wakeRefreshes.length >= MAX_WAKE_MISS_REFRESHES) {
        return { listed: entry.listed, refreshed: false };
      }
      entry.wakeRefreshes.push(now);
    }
    const request = listTeamBoards(team === undefined ? undefined : { team }).then(
      (listed) => {
        entry.listed = listed;
        entry.fetchedAt = Date.now();
        if (entry.inFlight === request) entry.inFlight = undefined;
        return listed;
      },
      (error: unknown) => {
        if (entry.inFlight === request) entry.inFlight = undefined;
        throw error;
      },
    );
    entry.inFlight = request;
  }
  return { listed: await entry.inFlight, refreshed: true };
}

function defaultListedBoard(directory: ListedBoardsResult): ListedBoard | undefined {
  return directory.defaultBoardId == null
    ? undefined
    : directory.boards.find((board) => board.id === directory.defaultBoardId);
}

function findListedBoard(directory: ListedBoardsResult, query: string): ListedBoard | undefined {
  if (BOARD_ID_PATTERN.test(query)) {
    return directory.boards.find((board) => board.id === query);
  }
  if (!isVercelBoardName(query)) return undefined;
  const normalized = normalizedNameKey(query);
  const byName = directory.boards.find((board) => normalizedNameKey(board.name) === normalized);
  if (byName !== undefined) return byName;
  return normalized === "general" ? defaultListedBoard(directory) : undefined;
}

async function entryListedBoard(
  entry: ResolvedBoardConfig,
  fallback: ResolvedBoardFallback,
  directory?: ListedBoardsResult,
  throttle = false,
): Promise<ListedBoard | undefined> {
  if (entry.url !== undefined) return undefined;
  let own = directory;
  if (own === undefined || (entry.team ?? null) !== (fallback.team ?? null)) {
    ({ listed: own } = await getDirectory(entry.team, { throttle }));
    if (own === undefined) {
      throw Object.assign(
        new Error(`Couldn't verify the settings for board "${entry.key}". Try again shortly.`),
        { code: "board_unverified" },
      );
    }
  }
  return findListedBoard(own, entry.id ?? entry.name ?? "");
}

async function matchStaticOverride(
  set: ResolvedBoardSet,
  fallback: ResolvedBoardFallback,
  listed: ListedBoard,
  directory: ListedBoardsResult,
  throttle = false,
): Promise<ResolvedBoardConfig | undefined> {
  const entries = [...set.byKey.values()];
  const byId = entries.find((entry) => entry.id === listed.id);
  if (byId !== undefined) return byId;
  const listedName = normalizedNameKey(listed.name);
  const isDefault = listed.id === directory.defaultBoardId;
  for (const entry of entries) {
    if (entry.id !== undefined || entry.name === undefined) continue;
    const name = normalizedNameKey(entry.name);
    if (name !== listedName && !(isDefault && name === "general")) continue;
    const own = await entryListedBoard(entry, fallback, directory, throttle);
    if (own?.id === listed.id) return entry;
  }
  return undefined;
}

function fallbackBoardConfig(
  set: ResolvedBoardSet,
  fallback: ResolvedBoardFallback,
  id: string,
  name?: string,
): ResolvedBoardConfig {
  return {
    ...fallback,
    id,
    key: id,
    ...(name !== undefined && { name }),
    registrationRouteBase: `${set.routeBase}/${id}`,
    routeBase: set.routeBase,
    shorthand: false,
  };
}

async function dynamicBoardConfig(
  set: ResolvedBoardSet,
  fallback: ResolvedBoardFallback,
  listed: ListedBoard,
  directory: ListedBoardsResult,
  throttle = false,
): Promise<ResolvedBoardConfig> {
  const override = await matchStaticOverride(set, fallback, listed, directory, throttle);
  if (override !== undefined) {
    return { ...override, id: listed.id, name: listed.name };
  }
  return fallbackBoardConfig(set, fallback, listed.id, listed.name);
}

function lookupStaticOrId(set: ResolvedBoardSet, ref: string): ResolvedBoardConfig | undefined {
  const direct = set.byKey.get(ref);
  if (direct !== undefined) return direct;
  if (!BOARD_ID_PATTERN.test(ref)) return undefined;
  return [...set.byKey.values()].find((entry) => entry.id === ref);
}

async function resolveFromDirectory(
  set: ResolvedBoardSet,
  fallback: ResolvedBoardFallback,
  pick: (directory: ListedBoardsResult) => ListedBoard | undefined,
  throttle = false,
): Promise<ResolvedBoardConfig | undefined> {
  let { listed, refreshed } = await getDirectory(fallback.team, { throttle });
  let found = listed === undefined ? undefined : pick(listed);
  if (found === undefined && !refreshed) {
    ({ listed } = await getDirectory(fallback.team, { fresh: true, throttle }));
    found = listed === undefined ? undefined : pick(listed);
  }
  if (found === undefined || listed === undefined) return undefined;
  return await dynamicBoardConfig(set, fallback, found, listed, throttle);
}

async function enrichMetadata(
  fallback: ResolvedBoardFallback,
  board: ResolvedBoardConfig,
  needsMetadata: boolean | undefined,
): Promise<ResolvedBoardConfig> {
  if (needsMetadata !== true) return board;
  const match = await entryListedBoard(board, fallback).catch(() => undefined);
  return match === undefined ? board : { ...board, id: match.id, name: match.name };
}

function staticBoardSummary(
  entry: ResolvedBoardConfig,
  extra?: { readonly default?: boolean },
): AccessibleBoardSummary {
  return {
    board: entry.key,
    ...(extra?.default !== undefined && { default: extra.default }),
    ...(entry.id !== undefined && { id: entry.id }),
    ...(entry.name !== undefined && { name: entry.name }),
    ...(entry.team !== undefined && { team: entry.team }),
  };
}

function singleBoardSet(
  routeBase: string,
  entry: Omit<ResolvedBoardConfig, "key" | "registrationRouteBase" | "routeBase" | "shorthand">,
): ResolvedBoardSet {
  const resolved: ResolvedBoardConfig = {
    ...entry,
    key: DEFAULT_BOARD_KEY,
    registrationRouteBase: routeBase,
    routeBase,
    shorthand: true,
  };
  return {
    byKey: new Map([[DEFAULT_BOARD_KEY, resolved]]),
    keys: [DEFAULT_BOARD_KEY],
    routeBase,
    shorthand: true,
  };
}

export function matchesBoard(board: ResolvedBoardConfig, ref: string): boolean {
  return board.key === ref || board.id === ref;
}

export function resolveBoards(settings: BoardSettings): ResolvedBoardSet {
  const routeBase = normalizeBoardRouteBase(settings.route);
  const pinnedByEnv = hasBoardUrlEnv();
  if (
    settings.boards === undefined &&
    (settings.id !== undefined ||
      settings.name !== undefined ||
      settings.url !== undefined ||
      pinnedByEnv)
  ) {
    return singleBoardSet(routeBase, {
      authorize: settings.authorize,
      authorizeClaim: settings.authorizeClaim,
      can: settings.can,
      ...(settings.id !== undefined && { id: settings.id }),
      ...(settings.name !== undefined && { name: settings.name }),
      profile: settings.profile,
      team: settings.team,
      url: settings.url,
      watchChannel: settings.watchChannel ?? DEFAULT_WATCH_CHANNEL,
    });
  }

  const rawBoards = settings.boards ?? {};
  const wildcard = rawBoards["*"];
  const wildcardObj = typeof wildcard === "object" && wildcard !== null ? wildcard : undefined;
  const wantsDiscovery =
    settings.boards === undefined || (wildcard !== undefined && wildcard !== false);
  const discover = !pinnedByEnv && wantsDiscovery;

  const byKey = new Map<string, ResolvedBoardConfig>();
  const keys: string[] = [];
  for (const [key, entry] of Object.entries(rawBoards)) {
    if (key === "*" || typeof entry !== "object" || entry === null) continue;
    const keyDerivedName =
      entry.name === undefined && entry.id === undefined && entry.url === undefined;
    const effectiveName = keyDerivedName ? key : entry.name;
    byKey.set(key, {
      authorize: entry.authorize ?? settings.authorize,
      authorizeClaim: entry.authorizeClaim ?? settings.authorizeClaim,
      can: entry.can ?? settings.can,
      ...(keyDerivedName && { ensure: false }),
      ...(entry.id !== undefined && { id: entry.id }),
      key,
      ...(effectiveName !== undefined && { name: effectiveName }),
      profile: entry.profile ?? settings.profile,
      registrationRouteBase: `${routeBase}/${key}`,
      routeBase,
      shorthand: false,
      team: entry.team ?? settings.team,
      url: entry.url,
      watchChannel: entry.watchChannel ?? settings.watchChannel ?? DEFAULT_WATCH_CHANNEL,
    });
    keys.push(key);
  }

  const defaults: ResolvedBoardFallback = {
    authorize: wildcardObj?.authorize ?? settings.authorize,
    authorizeClaim: wildcardObj?.authorizeClaim ?? settings.authorizeClaim,
    can: wildcardObj?.can ?? settings.can,
    profile: wildcardObj?.profile ?? settings.profile,
    team: wildcardObj?.team ?? settings.team,
    watchChannel: wildcardObj?.watchChannel ?? settings.watchChannel ?? DEFAULT_WATCH_CHANNEL,
  };

  if (!discover && keys.length === 0) {
    if (pinnedByEnv && wantsDiscovery) {
      return singleBoardSet(routeBase, defaults);
    }
    throw new Error(
      'Board extension `boards` without `"*"` (or with `"*": false`) must configure at least one board.',
    );
  }

  const fallback = discover ? defaults : undefined;

  return {
    byKey,
    ...(fallback !== undefined && { fallback }),
    keys,
    routeBase,
    shorthand: false,
  };
}

function selectStaticBoard(
  set: ResolvedBoardSet,
  requestedKey: string | undefined,
  sessionKey?: string | null,
): ResolvedBoardConfig {
  if (requestedKey !== undefined) {
    const found = lookupStaticOrId(set, requestedKey);
    if (found !== undefined) return found;
    throw new Error(`Unknown board "${requestedKey}". Configured boards: ${set.keys.join(", ")}.`);
  }
  if (sessionKey != null && sessionKey.length > 0) {
    const found = lookupStaticOrId(set, sessionKey);
    if (found !== undefined) return found;
    throw new Error(
      `Board "${sessionKey}" from this session is no longer configured. Configured boards: ${set.keys.join(", ")}.`,
    );
  }
  if (set.byKey.size === 1) {
    return set.byKey.values().next().value!;
  }
  throw new Error(
    `Pass \`board\` to choose which board to use. Configured boards: ${set.keys.join(", ")}.`,
  );
}

export async function selectBoardAsync(
  settings: BoardSettings,
  requestedKey: string | undefined,
  sessionKey?: string | null,
  options: { readonly needsMetadata?: boolean; readonly verify?: boolean } = {},
): Promise<ResolvedBoardConfig> {
  const set = resolveBoards(settings);
  const fallback = set.fallback;
  if (fallback === undefined) {
    return selectStaticBoard(set, requestedKey, sessionKey);
  }

  if (requestedKey !== undefined) {
    const staticHit = lookupStaticOrId(set, requestedKey);
    if (staticHit !== undefined) {
      return await enrichMetadata(fallback, staticHit, options.needsMetadata);
    }
    const resolved =
      BOARD_ID_PATTERN.test(requestedKey) || isVercelBoardName(requestedKey)
        ? await resolveFromDirectory(set, fallback, (directory) =>
            findListedBoard(directory, requestedKey),
          )
        : undefined;
    if (resolved !== undefined) return resolved;
    throw new Error(
      `Unknown or inaccessible board "${requestedKey}". Call \`boards\` to list boards you can access.`,
    );
  }

  if (sessionKey != null && sessionKey.length > 0) {
    const staticHit = lookupStaticOrId(set, sessionKey);
    if (staticHit !== undefined) {
      return await enrichMetadata(fallback, staticHit, options.needsMetadata);
    }
    if (BOARD_ID_PATTERN.test(sessionKey)) {
      if (
        options.needsMetadata !== true &&
        options.verify !== true &&
        ![...set.byKey.values()].some((entry) => entry.id === undefined && entry.url === undefined)
      ) {
        return fallbackBoardConfig(set, fallback, sessionKey);
      }
      const resolved = await resolveFromDirectory(set, fallback, (directory) =>
        directory.boards.find((board) => board.id === sessionKey),
      );
      if (resolved !== undefined) return resolved;
      throw new Error(`Board "${sessionKey}" from this session is no longer accessible.`);
    }
    throw new Error(`Board "${sessionKey}" from this session is no longer configured.`);
  }

  const defaultBoard = await resolveFromDirectory(set, fallback, defaultListedBoard);
  if (defaultBoard !== undefined) return defaultBoard;
  throw new Error(
    "This deployment has no access to the team's default board. Pass `board` (call `boards` to list available boards) or grant access to the default board.",
  );
}

export async function resolveWakeBoard(
  settings: BoardSettings,
  boardParam?: string,
): Promise<ResolvedBoardConfig | undefined> {
  const set = resolveBoards(settings);
  const fallback = set.fallback;
  if (boardParam === undefined) {
    if (set.shorthand) return set.byKey.values().next().value;
    if (fallback === undefined) return undefined;
    return await resolveFromDirectory(set, fallback, defaultListedBoard, true);
  }

  if (set.shorthand) return undefined;
  const staticHit = set.byKey.get(boardParam);
  if (staticHit !== undefined) return staticHit;
  if (fallback === undefined || !BOARD_ID_PATTERN.test(boardParam)) return undefined;
  return await resolveFromDirectory(
    set,
    fallback,
    (directory) => directory.boards.find((board) => board.id === boardParam),
    true,
  );
}

function chainStart(session: {
  readonly principal?: BoardPrincipal | null;
}): BoardOrigin | undefined {
  const { principal } = session;
  if (principal == null) return undefined;
  return { hops: 0, principal: { actor: principal.actor, id: principal.id, kind: principal.kind } };
}

function frozenCopy<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const member of Object.values(value)) deepFreeze(member);
    Object.freeze(value);
  }
  return value;
}

export function originKeyOf(settings: BoardSettings): string | undefined {
  return (
    settings.multiTenant?.originKey ??
    (process.env.BOARD_TOKEN || process.env.VERCEL_AUTH_TOKEN || undefined)
  );
}

export function isTenantSession(session: {
  readonly profile?: string | null;
  readonly team?: string | null;
}): boolean {
  return (session.profile != null && session.profile !== "") || session.team != null;
}

export async function listAccessibleBoards(
  settings: BoardSettings,
  session: BoardSessionRef = {},
): Promise<{
  readonly boards: readonly AccessibleBoardSummary[];
  readonly defaultBoardId: string | null;
}> {
  if (isTenantSession(session)) {
    const own = await selectSessionBoard(settings, undefined, session);
    return {
      boards: [
        {
          board: own.key,
          default: true,
          id: own.id,
          ...(own.team !== undefined && { team: own.team }),
        },
      ],
      defaultBoardId: own.id ?? null,
    };
  }
  const set = resolveBoards(settings);
  if (set.shorthand) {
    const entry = set.byKey.values().next().value!;
    return {
      boards: [staticBoardSummary(entry, { default: true })],
      defaultBoardId: entry.id ?? null,
    };
  }
  const fallback = set.fallback;
  if (fallback === undefined) {
    return {
      boards: [...set.byKey.values()].map((entry) => staticBoardSummary(entry)),
      defaultBoardId: null,
    };
  }

  const { listed } = await getDirectory(fallback.team, { fresh: true });
  const directory = listed!;
  const matchedStaticKeys = new Set<string>();
  const boards: AccessibleBoardSummary[] = await Promise.all(
    directory.boards.map(async (entry) => {
      const override = await matchStaticOverride(set, fallback, entry, directory);
      if (override !== undefined) matchedStaticKeys.add(override.key);
      const team = override?.team ?? fallback.team;
      return {
        board: override?.key ?? entry.id,
        default: entry.id === directory.defaultBoardId,
        id: entry.id,
        name: entry.name,
        ...(team !== undefined && { team }),
        ...(entry.visibility !== undefined && { visibility: entry.visibility }),
      };
    }),
  );
  for (const entry of set.byKey.values()) {
    if (!matchedStaticKeys.has(entry.key)) boards.push(staticBoardSummary(entry));
  }
  return { boards, defaultBoardId: directory.defaultBoardId };
}

export function formatConfiguredBoards(settings: BoardSettings): string | null {
  const set = resolveBoards(settings);
  if (set.shorthand) return null;
  const staticLines = [...set.byKey.values()].map((entry) => {
    const label = entry.name ?? entry.id ?? "team default board";
    const team = entry.team === undefined ? "" : ` (team \`${entry.team}\`)`;
    return `- \`${entry.key}\`: ${label}${team}`;
  });
  if (set.fallback === undefined) {
    const requirement =
      set.keys.length > 1
        ? "Outside a board session, pass `board` with one of the keys above to choose which board to use (except `watches`, which lists every board when `board` is omitted)."
        : `Pass \`board: "${set.keys[0]}"\` or leave \`board\` out to use it.`;
    return [
      "## Configured boards",
      "",
      ...staticLines,
      "",
      `In a session a board started, replies stay on that board and board tools default to that board. ${requirement}`,
    ].join("\n");
  }

  const teamNote = set.fallback.team === undefined ? "your team" : `team \`${set.fallback.team}\``;
  return [
    "## Boards",
    "",
    `You can use any accessible board on ${teamNote}. Call \`boards\` to discover available boards.`,
    ...(staticLines.length > 0 ? ["", "Configured boards:", "", ...staticLines] : []),
    "",
    "In a session a board started, replies stay on that board and board tools default to that board. Outside a board session, omitting `board` uses the team's default board (`General`); pass `board` with a board's name, ID (`brd_…`), or configured key to target another board.",
  ].join("\n");
}

const TENANT_TEAM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const TENANT_BOARD_PATTERN = /^brd_[A-Za-z0-9_-]{1,120}$/u;

export function parseTenant(
  team: string | undefined,
  board: string | undefined,
): { readonly team: string; readonly board: string } | null {
  if (team === undefined || board === undefined) return null;
  return TENANT_TEAM_PATTERN.test(team) && TENANT_BOARD_PATTERN.test(board)
    ? { board, team }
    : null;
}

export function tenantBoardConfig(
  settings: BoardSettings,
  tenant: { readonly team: string; readonly board: string },
): ResolvedBoardConfig {
  const routeBase = normalizeBoardRouteBase(settings.route);
  const raw = settings.boards ?? {};
  const configured = Object.values(raw).find(
    (entry) => typeof entry === "object" && entry !== null && entry.id === tenant.board,
  );
  const wildcard = raw["*"];
  const own =
    typeof configured === "object"
      ? configured
      : typeof wildcard === "object" && wildcard !== null
        ? wildcard
        : undefined;
  return {
    authorize: own?.authorize ?? settings.authorize,
    authorizeClaim: own?.authorizeClaim ?? settings.authorizeClaim,
    can: own?.can ?? settings.can,
    id: tenant.board,
    key: tenant.board,
    profile: own?.profile ?? settings.profile,
    registrationRouteBase: `${routeBase}/${tenant.team}/${tenant.board}`,
    routeBase,
    shorthand: false,
    team: tenant.team,
    tenant,
    watchChannel: own?.watchChannel ?? settings.watchChannel ?? DEFAULT_WATCH_CHANNEL,
  };
}

export function boardTenant(board: ResolvedBoardConfig): BoardTenant {
  return board.tenant ?? { board: board.id ?? board.key, team: board.team ?? null };
}

export async function selectSessionBoard(
  settings: BoardSettings,
  requestedKey: string | undefined,
  session: BoardSessionRef,
  options: { readonly needsMetadata?: boolean; readonly verify?: boolean } = {},
): Promise<ResolvedBoardConfig> {
  const profile = session.profile == null || session.profile === "" ? undefined : session.profile;
  if (!isTenantSession(session)) {
    return await selectBoardAsync(settings, requestedKey, session.board, options);
  }
  const resolve = settings.multiTenant?.session;
  if (resolve === undefined || profile === undefined) {
    throw new Error(
      "A scoped session can't act on this board: it needs a profile and `multiTenant.session` to turn it into grants.",
    );
  }
  const own =
    session.team != null && session.board != null
      ? tenantBoardConfig(settings, { board: session.board, team: session.team })
      : await selectBoardAsync(settings, undefined, session.board, options);
  const tenant =
    own.tenant ??
    boardTenant(
      options.needsMetadata === true
        ? await selectBoardAsync(settings, undefined, session.board, {})
        : own,
    );
  const origin = session.origin == null ? undefined : frozenCopy(session.origin);
  const stamped = origin ?? chainStart(session);
  const granted = await resolve({
    board: tenant.board,
    profile,
    team: tenant.team,
    ...(session.principal != null && { principal: frozenCopy(session.principal) }),
    ...(origin !== undefined && { origin }),
    ...(session.turn != null && { turn: frozenCopy(session.turn) }),
  });
  if (granted == null) throw new Error("This session may no longer act on this board.");
  if (
    granted.profile !== profile ||
    (granted.team != null && granted.team !== tenant.team) ||
    (granted.board != null && granted.board !== tenant.board)
  ) {
    throw new Error("The session's grants belong to a different profile or board.");
  }
  if (requestedKey !== undefined && !matchesBoard(own, requestedKey)) {
    throw new Error(`This session may reach only board "${own.key}", not "${requestedKey}".`);
  }
  const originKey = originKeyOf(settings);
  return {
    ...own,
    can: granted.can,
    profile: granted.profile,
    ...(granted.outgoing !== undefined && { outgoing: granted.outgoing }),
    ...(originKey !== undefined &&
      stamped !== undefined && {
        stamp: (messageId, schedule) =>
          originLabelFor(
            stamped,
            originKey,
            messageId,
            { profile: granted.profile, tenant },
            schedule,
          ),
      }),
  };
}
