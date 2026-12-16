/** Harness names the runner supports. Results, stores, and comparisons key by these names. */
export const HARNESSES = [
  "eve",
  "oracle",
  "codex",
  "claude-code",
  "opencode",
  "pi",
  "hermes",
  "fx",
] as const;

export type HarnessName = (typeof HARNESSES)[number];

const known = new Set<string>(HARNESSES);

export function isHarnessName(name: string): name is HarnessName {
  return known.has(name);
}

/** Harnesses that run an eve agent checkout, so hosted runs need an agent source and ref. */
export const EVE_FAMILY: ReadonlySet<string> = new Set<HarnessName>(["eve"]);

export function isEveFamily(name: string): boolean {
  return EVE_FAMILY.has(name);
}
