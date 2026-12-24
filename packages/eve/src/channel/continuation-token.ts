export function toChannelLocalContinuationToken(namespacedToken: string): string {
  const separatorIndex = namespacedToken.indexOf(":");
  return separatorIndex < 0 ? namespacedToken : namespacedToken.slice(separatorIndex + 1);
}

export function applyResolvedSessionKey(
  resolved: string | null | undefined,
  defaultKey: string,
): string {
  const trimmed = typeof resolved === "string" ? resolved.trim() : "";
  return trimmed.length > 0 ? trimmed : defaultKey;
}
