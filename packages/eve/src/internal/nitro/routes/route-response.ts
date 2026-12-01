export function routeErrorResponse(
  status: number,
  error: string,
  extra?: Record<string, unknown>,
): Response {
  return Response.json({ ...extra, error, ok: false }, { status });
}

export function noStoreJsonResponse(body: unknown): Response {
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}
