const REMOTE_REPLY_PREFIX = "eve:reply:v1:";
const DIRECT_SESSION_REPLY_PREFIX = `${REMOTE_REPLY_PREFIX}session:`;
const SIGN_IN_PREFIX = "eve:sign-in:v1:";
const DIRECT_SESSION_SIGN_IN_PREFIX = `${SIGN_IN_PREFIX}session:`;
const CALLBACK_SECRET_PATTERN = /^[A-Za-z0-9_-]{16,128}$/u;

export function remoteReplyHookToken(id: string): string {
  return `${REMOTE_REPLY_PREFIX}${id}`;
}

export function directSessionReplyHookToken(parentSessionId: string, secret: string): string {
  return `${DIRECT_SESSION_REPLY_PREFIX}${parentSessionId}:${secret}`;
}

export function parseDirectSessionReplyHookToken(
  token: string,
): { readonly parentSessionId: string; readonly secret: string } | undefined {
  if (!token.startsWith(DIRECT_SESSION_REPLY_PREFIX)) return undefined;
  const rest = token.slice(DIRECT_SESSION_REPLY_PREFIX.length);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return undefined;
  return { parentSessionId: rest.slice(0, sep), secret: rest.slice(sep + 1) };
}

export function isRemoteReplyHookToken(token: string): boolean {
  return token.startsWith(REMOTE_REPLY_PREFIX);
}

export function signInHookToken(id: string): string {
  return `${SIGN_IN_PREFIX}${id}`;
}

export function directSessionSignInHookToken(sessionId: string, secret: string): string {
  return `${DIRECT_SESSION_SIGN_IN_PREFIX}${sessionId}:${secret}`;
}

export function parseDirectSessionSignInHookToken(
  token: string,
): { readonly sessionId: string; readonly secret: string } | undefined {
  if (!token.startsWith(DIRECT_SESSION_SIGN_IN_PREFIX)) return undefined;
  const rest = token.slice(DIRECT_SESSION_SIGN_IN_PREFIX.length);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return undefined;
  const sessionId = rest.slice(0, sep);
  const secret = rest.slice(sep + 1);
  if (!CALLBACK_SECRET_PATTERN.test(secret)) return undefined;
  return { secret, sessionId };
}

export function isSignInCallbackToken(token: string): boolean {
  if (!token.startsWith(SIGN_IN_PREFIX)) return false;
  if (token.startsWith(DIRECT_SESSION_SIGN_IN_PREFIX)) {
    return parseDirectSessionSignInHookToken(token) !== undefined;
  }
  return token.length > SIGN_IN_PREFIX.length;
}
