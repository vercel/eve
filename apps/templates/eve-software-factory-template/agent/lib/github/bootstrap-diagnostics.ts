/**
 * Scrubs raw sandbox bootstrap failures so anything credential-shaped is removed
 * before it can reach an error or a log.
 */

/**
 * Credential-shaped fragments that must never surface: GitHub token literals,
 * tokens embedded in remote URLs, and authorization header values.
 */
const CREDENTIAL_PATTERNS = [
  /gh[pousr]_[A-Za-z0-9_]{8,}/g,
  /github_pat_[A-Za-z0-9_]{8,}/g,
  /x-access-token:[^@\s"']+/gi,
  /(?<=https?:\/\/)[^\s/@:"']+:[^\s/@"']+(?=@)/gi,
  /\b(?:authorization|proxy-authorization)\b\s*[:=][^\r\n]*/gi,
  /\bbasic\s+[A-Za-z0-9+/]{20,}={0,2}/gi,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{20,}/gi,
];

/**
 * Replaces anything credential-shaped in command output with a `[redacted]`
 * marker.
 *
 * @remarks
 * Defense in depth: the installation token is injected at the sandbox
 * firewall and never enters the sandbox, so command output should already be
 * clean, but nothing quoted into an error may depend on that.
 */
export function sanitizeCommandOutput(text: string): string {
  let sanitized = text;
  for (const pattern of CREDENTIAL_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[redacted]");
  }
  return sanitized;
}
