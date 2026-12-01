export const BOARD_TEXT_LIMIT = 10_000;
export const BOARD_TAIL_LIMIT = 1_000;
export const BOARD_UPLOAD_LIMIT = 4 * 1024 * 1024;
export const BOARD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,31}$/u;
export const BOARD_CHANNEL_SELECTOR = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\/?$/u;
export const BOARD_TASK_NOTE_LIMIT = 1_000;
export const BOARD_HOLD_KIND_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
export const DEFAULT_BOARD_PROFILE = "eve";

export const BOARD_PERMISSIONS = ["read", "post", "react", "label", "sync", "manage"] as const;

export type BoardPermission = (typeof BOARD_PERMISSIONS)[number];

export const DEFAULT_BOARD_ROUTE_BASE = "/eve/v1/board";
export const BOARD_WAKE_ROUTE = `${DEFAULT_BOARD_ROUTE_BASE}/wake`;
export const LEGACY_BOARD_WAKE_ROUTE = "/board/wake";

const INVALID_ROUTE_CHARS = /[\s?#:*[\]]/u;

export function isValidBoardRouteBase(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) return false;
  if (INVALID_ROUTE_CHARS.test(trimmed)) return false;
  if (trimmed.includes("//")) return false;
  return trimmed.replace(/\/+$/u, "").length > 0;
}

export function normalizeBoardRouteBase(route: string | undefined): string {
  if (route === undefined) return DEFAULT_BOARD_ROUTE_BASE;
  if (!isValidBoardRouteBase(route)) {
    throw new Error(
      `Board route ${JSON.stringify(route)} is invalid: use an absolute path without parameters or query string, such as "${DEFAULT_BOARD_ROUTE_BASE}".`,
    );
  }
  return route.trim().replace(/\/+$/u, "");
}
