export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

export async function verifyOrUnauthorized<T>(
  verify: () => Promise<T>,
  onFail?: (error: unknown) => void,
): Promise<T | Response> {
  try {
    return await verify();
  } catch (error) {
    onFail?.(error);
    return new Response("unauthorized", { status: 401 });
  }
}

export function parseJsonBodyOrNull(body: string): unknown | null {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}
