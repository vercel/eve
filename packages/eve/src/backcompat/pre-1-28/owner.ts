function legacyOwners(agentId: string | undefined): Record<string, unknown> | undefined {
  const raw = process.env.EVE_LEGACY_SESSION_OWNERS;
  if (!raw || !agentId || !/^(?:route:\/|workspace:).+/.test(agentId)) return undefined;
  try {
    const owners = JSON.parse(raw);
    if (owners && typeof owners === "object" && !Array.isArray(owners)) return owners;
  } catch {
    return undefined;
  }
  return undefined;
}

export function ownsLegacySession(agentId: string | undefined, sessionId: string): boolean {
  const owners = legacyOwners(agentId);
  return owners !== undefined && Object.hasOwn(owners, sessionId) && owners[sessionId] === agentId;
}

export function hasLegacySessions(agentId: string | undefined): boolean {
  const owners = legacyOwners(agentId);
  return owners !== undefined && Object.values(owners).includes(agentId);
}

export function isPre128Version(version: string | undefined): boolean {
  return typeof version === "string" && /^1\.(?:1\d|2[0-7])\.(?:0|[1-9]\d*)$/.test(version);
}
