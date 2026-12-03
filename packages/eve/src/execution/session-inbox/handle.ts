import { HookSchema } from "#compiled/@workflow/world/index.js";
import type { Hook } from "#internal/workflow/runtime.js";
import { readEnv } from "#runtime-env/env.js";
import { fromBase64, toBase64Url, utf8Bytes, utf8String } from "#shared/bytes.js";
import { constantTimeEqual, hmacSha256 } from "#shared/digest.js";

const DOMAIN = "eve:inbox:v1:";
const MAX_HANDLE_LENGTH = 8_192;

export type InboxHook = Omit<Hook, "metadata">;

const InboxHookSchema = HookSchema.omit({ metadata: true, resumeCapabilities: true });

function parseInboxHook(value: unknown): InboxHook | undefined {
  const result = InboxHookSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

function signingKey(): string | undefined {
  const key = readEnv("EVE_INBOX_HANDLE_SECRET");
  return key !== undefined && key.length >= 32 ? key : undefined;
}

function signature(body: string, key: string): Uint8Array {
  return hmacSha256(key, `${DOMAIN}${body}`);
}

export function issueInboxHandle(hook: unknown): string | undefined {
  const key = signingKey();
  if (key === undefined) return undefined;
  const parsed = parseInboxHook(hook);
  if (parsed?.resumeContext?.encryptionPublicKey === undefined) return undefined;
  const descriptor = {
    ...parsed,
    resumeContext: { ...parsed.resumeContext, traceCarrier: undefined },
  };
  const body = toBase64Url(utf8Bytes(JSON.stringify(descriptor)));
  const handle = `v1.${body}.${toBase64Url(signature(body, key))}`;
  return handle.length <= MAX_HANDLE_LENGTH ? handle : undefined;
}

export function readInboxHandle(handle: string): InboxHook | undefined {
  const key = signingKey();
  if (key === undefined || handle.length > MAX_HANDLE_LENGTH) return undefined;
  const [version, body, mac, extra] = handle.split(".");
  if (version !== "v1" || body === undefined || mac === undefined || extra !== undefined)
    return undefined;
  const expected = signature(body, key);
  const received = fromBase64(mac);
  if (!constantTimeEqual(expected, received)) return undefined;
  try {
    return parseInboxHook(JSON.parse(utf8String(fromBase64(body))));
  } catch {
    return undefined;
  }
}

export interface RememberedInboxOwner {
  readonly hook: InboxHook;
  readonly sessionId: string;
}

const rememberedOwners = new Map<string, RememberedInboxOwner>();
const REMEMBERED_OWNERS_LIMIT = 10_000;

export function rememberInboxOwner(hook: unknown, sessionId: string): void {
  const parsed = parseInboxHook(hook);
  if (parsed?.resumeContext?.encryptionPublicKey === undefined) return;
  rememberedOwners.delete(parsed.token);
  if (rememberedOwners.size >= REMEMBERED_OWNERS_LIMIT) {
    const oldest = rememberedOwners.keys().next();
    if (oldest.done !== true) rememberedOwners.delete(oldest.value);
  }
  rememberedOwners.set(parsed.token, { hook: parsed, sessionId });
}

export function recallInboxOwner(token: string): RememberedInboxOwner | undefined {
  return rememberedOwners.get(token);
}

export function forgetInboxOwner(token: string): void {
  rememberedOwners.delete(token);
}
