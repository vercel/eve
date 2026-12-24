export function readEnvironmentPort(
  raw: string | undefined = process.env.PORT,
): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }

  const parsed = Number(raw);

  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error(
      `Invalid PORT environment variable "${raw}". Expected an integer between 0 and 65535.`,
    );
  }

  return parsed;
}
