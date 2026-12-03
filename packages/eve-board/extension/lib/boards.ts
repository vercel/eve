import type { BoardAuthorize } from "./authorize.ts";
import {
  BOARD_ID_PATTERN,
  isVercelBoardName,
  listTeamBoards,
  normalizeBoardName,
  type BoardCan,
  type BoardSettings,
  type ListedBoard,
  type ListedBoardsResult,
} from "./client.ts";
import { normalizeBoardRouteBase } from "./route.ts";

export const DEFAULT_BOARD_KEY = "default";
export const DEFAULT_WATCH_CHANNEL = "eve-config/watches";

const DISCOVERY_TTL_MS = 60_000;
const WAKE_MISS_WINDOW_MS = 60_000;
const MAX_WAKE_MISS_REFRESHES = 5;
const MAX_DIRECTORY_TEAMS = 32;

export type BoardResolutionMode = "single" | "static" | "discover";

export interface ResolvedBoardConfig {
  readonly key: string;
  readonly shorthand: boolean;
  readonly id?: string;
  readonly name?: string;
  readonly ensure?: boolean;
  readonly team?: string;
  readonly url?: string;
  readonly profile?: string;
  readonly can?: BoardCan;
  readonly watchChannel: string;
  readonly authorize?: BoardAuthorize;
  readonly routeBase: string;
  readonly registrationRouteBase: string;
}

export interface ResolvedBoardFallback {
  readonly team?: string;
  readonly profile?: string;
  readonly can?: BoardCan;
  readonly watchChannel: string;
  readonly authorize?: BoardAuthorize;
}

export interface ResolvedBoardSet {
  readonly mode: BoardResolutionMode;
  readonly shorthand: boolean;
  readonly discover: boolean;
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
  wakeMissRefreshes: number[];
}

const directoryCache = new Map<string, DirectoryEntry>();

function hasBoardUrlEnv(): boolean {
  return Boolean(process.env.BOARD_URL?.trim());
}

function normalizedNameKey(name: string): string {
  return normalizeBoardName(name).toLowerCase();
}

function directoryKey(team?: string): string {
  return JSON.stringify([team ?? null, process.env.BOARD_TOKEN ?? null]);
}

function directoryEntry(team?: string): DirectoryEntry {
  const key = directoryKey(team);
  const existing = directoryCache.get(key);
  if (existing !== undefined) {
    directoryCache.delete(key);
    directoryCache.set(key, existing);
    return existing;
  }
  const created: DirectoryEntry = { fetchedAt: 0, wakeMissRefreshes: [] };
  directoryCache.set(key, created);
  if (directoryCache.size > MAX_DIRECTORY_TEAMS) {
    const oldest = directoryCache.keys().next().value;
    if (oldest !== undefined) directoryCache.delete(oldest);
  }
  return created;
}

function peekDirectory(team?: string): ListedBoardsResult | undefined {
  return directoryCache.get(directoryKey(team))?.listed;
}

async function getDirectory(
  team?: string,
  options: { readonly fresh?: boolean; readonly forWakeMiss?: boolean } = {},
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
  if (options.forWakeMiss === true) {
    entry.wakeMissRefreshes = entry.wakeMissRefreshes.filter(
      (timestamp) => now - timestamp < WAKE_MISS_WINDOW_MS,
    );
    if (entry.wakeMissRefreshes.length >= MAX_WAKE_MISS_REFRESHES) {
      return { listed: entry.listed, refreshed: false };
    }
    entry.wakeMissRefreshes.push(now);
  }
  if (entry.inFlight === undefined) {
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

function sameDiscoveryTeam(
  entry: ResolvedBoardConfig,
  fallbackTeam: string | undefined,
  listedTeamId?: string,
): boolean {
  if (entry.url !== undefined) return false;
  if ((entry.team ?? null) === (fallbackTeam ?? null)) return true;
  return listedTeamId !== undefined && entry.team === listedTeamId;
}

export function matchStaticOverride(
  set: ResolvedBoardSet,
  listed: ListedBoard,
  allBoards: readonly ListedBoard[],
  defaultBoardId: string | null,
): ResolvedBoardConfig | undefined {
  if (!set.discover || set.fallback === undefined || set.byKey.size === 0) return undefined;
  const candidates = [...set.byKey.values()].filter((entry) =>
    sameDiscoveryTeam(entry, set.fallback!.team, listed.teamId),
  );
  const byId = candidates.find((entry) => entry.id === listed.id);
  if (byId !== undefined) return byId;
  const targetName = normalizedNameKey(listed.name);
  const byName = candidates.find(
    (entry) => entry.name !== undefined && normalizedNameKey(entry.name) === targetName,
  );
  if (byName !== undefined) return byName;
  if (listed.id === defaultBoardId) {
    const explicitDefault = candidates.find(
      (entry) => entry.id === undefined && entry.name === undefined,
    );
    if (explicitDefault !== undefined) return explicitDefault;
    const hasLiteralGeneral = allBoards.some(
      (board) => normalizedNameKey(board.name) === "general",
    );
    if (!hasLiteralGeneral) {
      return candidates.find(
        (entry) =>
          entry.id === undefined &&
          entry.name !== undefined &&
          normalizedNameKey(entry.name) === "general",
      );
    }
  }
  return undefined;
}

function dynamicBoardConfig(
  set: ResolvedBoardSet,
  listed: ListedBoard,
  allBoards: readonly ListedBoard[],
  defaultBoardId: string | null,
): ResolvedBoardConfig {
  const override = matchStaticOverride(set, listed, allBoards, defaultBoardId);
  if (override !== undefined) {
    return override.name !== undefined ? override : { ...override, name: listed.name };
  }
  const fallback = set.fallback!;
  return {
    authorize: fallback.authorize,
    can: fallback.can,
    ensure: false,
    id: listed.id,
    key: listed.id,
    name: listed.name,
    profile: fallback.profile,
    registrationRouteBase: `${set.routeBase}/${listed.id}`,
    routeBase: set.routeBase,
    shorthand: false,
    team: fallback.team,
    watchChannel: fallback.watchChannel,
  };
}

function fallbackBoardConfigById(set: ResolvedBoardSet, id: string): ResolvedBoardConfig {
  const fallback = set.fallback!;
  return {
    authorize: fallback.authorize,
    can: fallback.can,
    ensure: false,
    id,
    key: id,
    profile: fallback.profile,
    registrationRouteBase: `${set.routeBase}/${id}`,
    routeBase: set.routeBase,
    shorthand: false,
    team: fallback.team,
    watchChannel: fallback.watchChannel,
  };
}

function hasSameTeamNameOverride(set: ResolvedBoardSet): boolean {
  if (!set.discover || set.fallback === undefined) return false;
  for (const entry of set.byKey.values()) {
    if (entry.url !== undefined || entry.id !== undefined) continue;
    if ((entry.team ?? null) === (set.fallback.team ?? null)) return true;
  }
  return false;
}

function findListedBoard(listed: ListedBoardsResult, query: string): ListedBoard | undefined {
  if (BOARD_ID_PATTERN.test(query)) {
    return listed.boards.find((board) => board.id === query);
  }
  if (!isVercelBoardName(query)) return undefined;
  const normalized = normalizedNameKey(query);
  const byName = listed.boards.find((board) => normalizedNameKey(board.name) === normalized);
  if (byName !== undefined) return byName;
  if (normalized === "general" && listed.defaultBoardId !== null) {
    return listed.boards.find((board) => board.id === listed.defaultBoardId);
  }
  return undefined;
}

export function resolveBoards(settings: BoardSettings): ResolvedBoardSet {
  const routeBase = normalizeBoardRouteBase(settings.route);
  if (settings.boards === undefined) {
    const pinned =
      settings.id !== undefined ||
      settings.name !== undefined ||
      settings.url !== undefined ||
      (settings.team === undefined && hasBoardUrlEnv());
    if (pinned) {
      const entry: ResolvedBoardConfig = {
        authorize: settings.authorize,
        can: settings.can,
        ...(settings.id !== undefined && { id: settings.id }),
        key: DEFAULT_BOARD_KEY,
        ...(settings.name !== undefined && { name: settings.name }),
        profile: settings.profile,
        registrationRouteBase: routeBase,
        routeBase,
        shorthand: true,
        team: settings.team,
        url: settings.url,
        watchChannel: settings.watchChannel ?? DEFAULT_WATCH_CHANNEL,
      };
      return {
        byKey: new Map([[DEFAULT_BOARD_KEY, entry]]),
        discover: false,
        keys: [DEFAULT_BOARD_KEY],
        mode: "single",
        routeBase,
        shorthand: true,
      };
    }
    return {
      byKey: new Map(),
      discover: true,
      fallback: {
        authorize: settings.authorize,
        can: settings.can,
        profile: settings.profile,
        team: settings.team,
        watchChannel: settings.watchChannel ?? DEFAULT_WATCH_CHANNEL,
      },
      keys: [],
      mode: "discover",
      routeBase,
      shorthand: false,
    };
  }

  const wildcard = settings.boards["*"];
  const discover = wildcard !== false;
  const wildcardObj = typeof wildcard === "object" && wildcard !== null ? wildcard : undefined;
  const fallback: ResolvedBoardFallback | undefined = discover
    ? {
        authorize: wildcardObj?.authorize ?? settings.authorize,
        can: wildcardObj?.can ?? settings.can,
        profile: wildcardObj?.profile ?? settings.profile,
        team: wildcardObj?.team ?? settings.team,
        watchChannel: wildcardObj?.watchChannel ?? settings.watchChannel ?? DEFAULT_WATCH_CHANNEL,
      }
    : undefined;

  const byKey = new Map<string, ResolvedBoardConfig>();
  const keys: string[] = [];
  for (const [key, entry] of Object.entries(settings.boards)) {
    if (key === "*" || typeof entry !== "object" || entry === null) continue;
    const effectiveName =
      entry.name ?? (entry.id === undefined && entry.url === undefined ? key : undefined);
    byKey.set(key, {
      authorize: entry.authorize ?? settings.authorize,
      can: entry.can ?? settings.can,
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
  if (!discover && keys.length === 0) {
    throw new Error(
      'Board extension `boards` with `"*": false` must configure at least one board.',
    );
  }
  return {
    byKey,
    discover,
    ...(fallback !== undefined && { fallback }),
    keys,
    mode: discover ? "discover" : "static",
    routeBase,
    shorthand: false,
  };
}

export function lookupBoard(set: ResolvedBoardSet, key: string): ResolvedBoardConfig | undefined {
  return set.byKey.get(key);
}

export function selectBoard(
  set: ResolvedBoardSet,
  requestedKey: string | undefined,
  sessionKey?: string | null,
): ResolvedBoardConfig {
  if (requestedKey !== undefined) {
    const found = lookupBoard(set, requestedKey);
    if (found !== undefined) return found;
    throw new Error(`Unknown board "${requestedKey}". Configured boards: ${set.keys.join(", ")}.`);
  }
  if (sessionKey != null && sessionKey.length > 0) {
    const found = lookupBoard(set, sessionKey);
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
  options: { readonly needsMetadata?: boolean } = {},
): Promise<ResolvedBoardConfig> {
  const set = resolveBoards(settings);
  if (!set.discover || set.fallback === undefined) {
    return selectBoard(set, requestedKey, sessionKey);
  }

  if (requestedKey !== undefined) {
    const staticHit = lookupBoard(set, requestedKey);
    if (staticHit !== undefined) return staticHit;
    if (BOARD_ID_PATTERN.test(requestedKey)) {
      const staticById = [...set.byKey.values()].find(
        (entry) => entry.id === requestedKey && sameDiscoveryTeam(entry, set.fallback!.team),
      );
      if (staticById !== undefined) return staticById;
    }
    let { listed, refreshed } = await getDirectory(set.fallback.team);
    let found = listed === undefined ? undefined : findListedBoard(listed, requestedKey);
    if (found === undefined && !refreshed) {
      ({ listed } = await getDirectory(set.fallback.team, { fresh: true }));
      found = listed === undefined ? undefined : findListedBoard(listed, requestedKey);
    }
    if (found !== undefined && listed !== undefined) {
      return dynamicBoardConfig(set, found, listed.boards, listed.defaultBoardId);
    }
    throw new Error(
      `Unknown or inaccessible board "${requestedKey}". Call \`boards\` to list boards you can access.`,
    );
  }

  if (sessionKey != null && sessionKey.length > 0) {
    const staticHit = lookupBoard(set, sessionKey);
    if (staticHit !== undefined) return staticHit;
    if (BOARD_ID_PATTERN.test(sessionKey)) {
      const staticById = [...set.byKey.values()].find(
        (entry) => entry.id === sessionKey && sameDiscoveryTeam(entry, set.fallback!.team),
      );
      if (staticById !== undefined) return staticById;
      const needsLookup = options.needsMetadata === true || hasSameTeamNameOverride(set);
      if (!needsLookup) {
        const cached = peekDirectory(set.fallback.team);
        const found = cached?.boards.find((board) => board.id === sessionKey);
        return found !== undefined && cached !== undefined
          ? dynamicBoardConfig(set, found, cached.boards, cached.defaultBoardId)
          : fallbackBoardConfigById(set, sessionKey);
      }
      let { listed, refreshed } = await getDirectory(set.fallback.team);
      let found = listed?.boards.find((board) => board.id === sessionKey);
      if (found === undefined && !refreshed) {
        ({ listed } = await getDirectory(set.fallback.team, { fresh: true }));
        found = listed?.boards.find((board) => board.id === sessionKey);
      }
      if (found !== undefined && listed !== undefined) {
        return dynamicBoardConfig(set, found, listed.boards, listed.defaultBoardId);
      }
      throw new Error(`Board "${sessionKey}" from this session is no longer accessible.`);
    }
    throw new Error(`Board "${sessionKey}" from this session is no longer configured.`);
  }

  let { listed, refreshed } = await getDirectory(set.fallback.team);
  let defaultBoard =
    listed?.defaultBoardId == null
      ? undefined
      : listed.boards.find((board) => board.id === listed!.defaultBoardId);
  if (defaultBoard === undefined && !refreshed) {
    ({ listed } = await getDirectory(set.fallback.team, { fresh: true }));
    defaultBoard =
      listed?.defaultBoardId == null
        ? undefined
        : listed.boards.find((board) => board.id === listed!.defaultBoardId);
  }
  if (defaultBoard !== undefined && listed !== undefined) {
    return dynamicBoardConfig(set, defaultBoard, listed.boards, listed.defaultBoardId);
  }
  throw new Error(
    "This deployment has no access to the team's default board. Pass `board` (call `boards` to list available boards) or grant access to the default board.",
  );
}

export async function resolveWakeBoard(
  settings: BoardSettings,
  boardParam?: string,
): Promise<ResolvedBoardConfig | undefined> {
  const set = resolveBoards(settings);
  if (boardParam === undefined) {
    if (set.mode === "single") return set.byKey.values().next().value;
    if (!set.discover || set.fallback === undefined) return undefined;
    let { listed, refreshed } = await getDirectory(set.fallback.team);
    let defaultBoard =
      listed?.defaultBoardId == null
        ? undefined
        : listed.boards.find((board) => board.id === listed!.defaultBoardId);
    if (defaultBoard === undefined && !refreshed) {
      ({ listed } = await getDirectory(set.fallback.team, { forWakeMiss: true, fresh: true }));
      defaultBoard =
        listed?.defaultBoardId == null
          ? undefined
          : listed.boards.find((board) => board.id === listed!.defaultBoardId);
    }
    if (defaultBoard === undefined || listed === undefined) return undefined;
    return dynamicBoardConfig(set, defaultBoard, listed.boards, listed.defaultBoardId);
  }

  if (set.mode === "single") return undefined;
  const staticHit = lookupBoard(set, boardParam);
  if (staticHit !== undefined) return staticHit;
  if (!set.discover || set.fallback === undefined) return undefined;
  if (!BOARD_ID_PATTERN.test(boardParam)) return undefined;

  let { listed, refreshed } = await getDirectory(set.fallback.team);
  let found = listed?.boards.find((board) => board.id === boardParam);
  if (found === undefined && !refreshed) {
    ({ listed } = await getDirectory(set.fallback.team, { forWakeMiss: true, fresh: true }));
    found = listed?.boards.find((board) => board.id === boardParam);
  }
  if (found === undefined || listed === undefined) return undefined;
  return dynamicBoardConfig(set, found, listed.boards, listed.defaultBoardId);
}

export async function listAccessibleBoards(settings: BoardSettings): Promise<{
  readonly boards: readonly AccessibleBoardSummary[];
  readonly defaultBoardId: string | null;
}> {
  const set = resolveBoards(settings);
  if (set.mode === "single") {
    const entry = set.byKey.values().next().value!;
    return {
      boards: [
        {
          board: entry.key,
          default: true,
          ...(entry.id !== undefined && { id: entry.id }),
          ...(entry.name !== undefined && { name: entry.name }),
          ...(entry.team !== undefined && { team: entry.team }),
        },
      ],
      defaultBoardId: entry.id ?? null,
    };
  }
  if (!set.discover || set.fallback === undefined) {
    return {
      boards: [...set.byKey.values()].map((entry) => ({
        board: entry.key,
        ...(entry.id !== undefined && { id: entry.id }),
        ...(entry.name !== undefined && { name: entry.name }),
        ...(entry.team !== undefined && { team: entry.team }),
      })),
      defaultBoardId: null,
    };
  }

  const { listed: fetched } = await getDirectory(set.fallback.team, { fresh: true });
  const listed = fetched ?? {
    boards: [],
    defaultBoardId: null,
  };
  const matchedStaticKeys = new Set<string>();
  const boards: AccessibleBoardSummary[] = listed.boards.map((entry) => {
    const override = matchStaticOverride(set, entry, listed.boards, listed.defaultBoardId);
    if (override !== undefined) matchedStaticKeys.add(override.key);
    const team = override?.team ?? set.fallback!.team;
    return {
      board: override?.key ?? entry.id,
      default: entry.id === listed.defaultBoardId,
      id: entry.id,
      name: entry.name,
      ...(team !== undefined && { team }),
      ...(entry.visibility !== undefined && { visibility: entry.visibility }),
    };
  });
  for (const entry of set.byKey.values()) {
    if (matchedStaticKeys.has(entry.key)) continue;
    boards.push({
      board: entry.key,
      ...(entry.id !== undefined && { id: entry.id }),
      ...(entry.name !== undefined && { name: entry.name }),
      ...(entry.team !== undefined && { team: entry.team }),
    });
  }
  return { boards, defaultBoardId: listed.defaultBoardId };
}

export function resolveSessionBoard(
  settings: BoardSettings,
  sessionKey?: string | null,
): ResolvedBoardConfig {
  const set = resolveBoards(settings);
  if (sessionKey != null && sessionKey.length > 0) {
    const found = lookupBoard(set, sessionKey);
    if (found !== undefined) return found;
    if (set.discover && set.fallback !== undefined && BOARD_ID_PATTERN.test(sessionKey)) {
      const staticById = [...set.byKey.values()].find(
        (entry) => entry.id === sessionKey && sameDiscoveryTeam(entry, set.fallback!.team),
      );
      if (staticById !== undefined) return staticById;
      const cached = peekDirectory(set.fallback.team);
      const listed = cached?.boards.find((board) => board.id === sessionKey);
      if (listed !== undefined && cached !== undefined) {
        return dynamicBoardConfig(set, listed, cached.boards, cached.defaultBoardId);
      }
      return fallbackBoardConfigById(set, sessionKey);
    }
    throw new Error(
      set.keys.length > 0
        ? `Board "${sessionKey}" from this session is no longer configured. Configured boards: ${set.keys.join(", ")}.`
        : `Board "${sessionKey}" from this session is no longer configured.`,
    );
  }
  if (set.byKey.size === 1 && !set.discover) {
    return set.byKey.values().next().value!;
  }
  if (set.discover && set.fallback !== undefined) {
    const cached = peekDirectory(set.fallback.team);
    const defaultBoard =
      cached?.defaultBoardId == null
        ? undefined
        : cached.boards.find((board) => board.id === cached.defaultBoardId);
    if (defaultBoard !== undefined && cached !== undefined) {
      return dynamicBoardConfig(set, defaultBoard, cached.boards, cached.defaultBoardId);
    }
    const staticGeneral = [...set.byKey.values()].find(
      (entry) =>
        sameDiscoveryTeam(entry, set.fallback!.team) &&
        entry.id === undefined &&
        (entry.name === undefined || normalizedNameKey(entry.name) === "general"),
    );
    if (staticGeneral !== undefined) return staticGeneral;
    return {
      authorize: set.fallback.authorize,
      can: set.fallback.can,
      key: DEFAULT_BOARD_KEY,
      profile: set.fallback.profile,
      registrationRouteBase: set.routeBase,
      routeBase: set.routeBase,
      shorthand: false,
      team: set.fallback.team,
      watchChannel: set.fallback.watchChannel,
    };
  }
  throw new Error(
    `This board session has no board key, and multiple boards are configured (${set.keys.join(", ")}).`,
  );
}

export function resolveAttachmentBoard(
  settings: BoardSettings,
  boardKey: string | undefined,
): ResolvedBoardConfig | undefined {
  const set = resolveBoards(settings);
  if (boardKey === undefined) {
    if (set.byKey.size === 1 && !set.discover) return set.byKey.values().next().value;
    if (set.discover) return resolveSessionBoard(settings, undefined);
    return undefined;
  }
  const staticHit = lookupBoard(set, boardKey);
  if (staticHit !== undefined) return staticHit;
  if (set.discover && BOARD_ID_PATTERN.test(boardKey)) {
    return resolveSessionBoard(settings, boardKey);
  }
  return undefined;
}

export function formatConfiguredBoards(settings: BoardSettings): string | null {
  const set = resolveBoards(settings);
  if (set.mode === "single") return null;
  if (set.mode === "static") {
    const lines = [...set.byKey.values()].map((entry) => {
      const label = entry.name ?? entry.id ?? "team default board";
      const team = entry.team === undefined ? "" : ` (team \`${entry.team}\`)`;
      return `- \`${entry.key}\`: ${label}${team}`;
    });
    const requirement =
      set.keys.length > 1
        ? "Outside a board session, pass `board` with one of the keys above to choose which board to use (except `watches`, which lists every board when `board` is omitted)."
        : `Pass \`board: "${set.keys[0]}"\` or leave \`board\` out to use it.`;
    return [
      "## Configured boards",
      "",
      ...lines,
      "",
      `In a session a board started, replies stay on that board and board tools default to that board. ${requirement}`,
    ].join("\n");
  }

  const teamNote = set.fallback?.team === undefined ? "your team" : `team \`${set.fallback.team}\``;
  const staticLines = [...set.byKey.values()].map((entry) => {
    const label = entry.name ?? entry.id ?? "team default board";
    const team = entry.team === undefined ? "" : ` (team \`${entry.team}\`)`;
    return `- \`${entry.key}\`: ${label}${team}`;
  });
  return [
    "## Boards",
    "",
    `You can use any accessible board on ${teamNote}. Call \`boards\` to discover available boards.`,
    ...(staticLines.length > 0 ? ["", "Configured boards:", "", ...staticLines] : []),
    "",
    "In a session a board started, replies stay on that board and board tools default to that board. Outside a board session, omitting `board` uses the team's default board (`General`); pass `board` with a board's name, ID (`brd_…`), or configured key to target another board.",
  ].join("\n");
}
