import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const PASSWORD_SESSION_COOKIE_NAME = "eve_session";
export const PASSWORD_SESSION_MAX_AGE = 60 * 60 * 24 * 30;

const TOKEN_VERSION = "v1";
const SUBJECT_PATTERN = /^visitor:[a-f0-9-]+$/i;

export function getChatPassword(): string {
  return process.env.EVE_CHAT_PASSWORD?.trim() ?? "";
}

export function isPasswordConfigured(): boolean {
  return getChatPassword().length > 0;
}

export function verifyChatPassword(candidate: string): boolean {
  const expected = getChatPassword();
  if (!expected) return false;
  return timingSafeEqual(hash(candidate), hash(expected));
}

export function createPasswordSessionToken(now = Date.now()): string {
  const subject = `visitor:${randomUUID()}`;
  const expiresAt = Math.floor(now / 1000) + PASSWORD_SESSION_MAX_AGE;
  const payload = `${TOKEN_VERSION}.${subject}.${expiresAt}`;
  return `${payload}.${sign(payload)}`;
}

export function verifyPasswordSessionSubject(
  token: string | undefined,
  now = Date.now(),
): string | undefined {
  if (!token || !isPasswordConfigured()) return undefined;

  const [version, subject, expiresAtRaw, signature, ...extra] = token.split(".");
  const expiresAt = Number(expiresAtRaw);

  if (
    version !== TOKEN_VERSION ||
    !subject ||
    !SUBJECT_PATTERN.test(subject) ||
    !signature ||
    extra.length > 0 ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= Math.floor(now / 1000)
  ) {
    return undefined;
  }

  const valid = timingSafeEqual(hash(signature), hash(sign(`${version}.${subject}.${expiresAt}`)));
  return valid ? subject : undefined;
}

export function getPasswordSubjectFromHeaders(headers: Headers): string | undefined {
  const cookie = headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${PASSWORD_SESSION_COOKIE_NAME}=`));

  return verifyPasswordSessionSubject(
    cookie ? safeDecode(cookie.slice(PASSWORD_SESSION_COOKIE_NAME.length + 1)) : undefined,
  );
}

function safeDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

function hash(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function sign(payload: string): string {
  return createHmac("sha256", getChatPassword()).update(payload).digest("base64url");
}
