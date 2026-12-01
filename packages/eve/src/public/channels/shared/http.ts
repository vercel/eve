export async function parseJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function normalizeMediaType(
  raw: string | null | undefined,
  fallback = "application/octet-stream",
): string {
  const trimmed = raw?.split(";")[0]?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : fallback;
}
