export function coreHostRealmFor(frame: unknown): string {
  return typeof frame === "string" && /\.ts(?::\d|$)/.test(frame) ? ":src" : "";
}

function currentModuleFrame(): string | undefined {
  const stack = new Error().stack;
  if (typeof stack !== "string") return undefined;
  const lines = stack.split("\n");
  return lines[0]?.startsWith("Error") ? lines[1] : lines[0];
}

export const MODULE_REALM = coreHostRealmFor(currentModuleFrame());
