import { ClientSessionStrandedError } from "#client/client-error.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import type { ErrorInfo } from "#protocol/session-events/envelope.js";

export class InterruptedError extends Error {
  constructor() {
    super("Interrupted");
    this.name = "InterruptedError";
  }
}

export function interruptedError(): InterruptedError {
  return new InterruptedError();
}

export function isInterruptedError(error: unknown): boolean {
  return error instanceof InterruptedError;
}

export function failureKey(error: ErrorInfo): string {
  return `${error.id ?? ""}:${error.code}:${error.message}`;
}

export function formatFailureMessage({ code, message }: ErrorInfo): string {
  if (message === code || message.startsWith(`${code}:`) || message.startsWith(`${code} `))
    return message;
  return `${code}: ${message}`;
}

export function formatFailureDetail(error: ErrorInfo): string | undefined {
  return error.id === undefined ? undefined : `Error ID: ${error.id}`;
}

const LOCAL_HINT_OVERRIDES: Readonly<Record<string, string>> = {
  "gateway-auth-invalid-api-key":
    "Run /model to refresh credentials, or update AI_GATEWAY_API_KEY in .env.local (a stale shell export can shadow it).",
  "gateway-auth-invalid-oidc-token":
    "Run /model to refresh the OIDC token, or set AI_GATEWAY_API_KEY in .env.local.",
  "gateway-auth-missing-credentials":
    "Run /model to connect this to a project and refresh AI Gateway credentials, or set AI_GATEWAY_API_KEY manually in .env.local.",
};

export function localFailureHint(error: ErrorInfo): string | undefined {
  return LOCAL_HINT_OVERRIDES[error.code];
}

export function formatStrandedSessionNotice(
  error: unknown,
  input: { readonly localServer: boolean; readonly sessionId: string | undefined },
): string | undefined {
  if (!(error instanceof ClientSessionStrandedError)) return undefined;
  const versions = [
    error.eveVersion === undefined ? undefined : `built by eve ${error.eveVersion}`,
    input.localServer
      ? `this dev server runs eve ${resolveInstalledPackageInfo().version}`
      : undefined,
  ].filter((part) => part !== undefined);
  const detail = versions.length === 0 ? "" : ` (${versions.join("; ")})`;
  const session = `Session ${input.sessionId ?? "unknown"}`;
  return `${session} is stranded${detail}: the deployment that ran it is no longer available. The session cannot continue. Run /new to end it and start a fresh session.`;
}
