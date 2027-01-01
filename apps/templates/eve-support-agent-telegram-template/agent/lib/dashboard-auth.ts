import { timingSafeEqual } from "node:crypto";

export function isLocalDev(): boolean {
  return (
    process.env.EVE_DEV === "1" ||
    (process.env.VERCEL === "1" && process.env.VERCEL_ENV === "development")
  );
}

export function timingSafeMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractDashboardToken(request: Request): string {
  const headerToken = request.headers.get("x-dashboard-secret");
  if (headerToken) return headerToken;

  const auth = request.headers.get("authorization") ?? "";
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, "");
  }
  if (/^Basic\s+/i.test(auth)) {
    try {
      const decoded = Buffer.from(auth.replace(/^Basic\s+/i, ""), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon !== -1) return decoded.slice(colon + 1);
    } catch {
      return "";
    }
  }
  return "";
}

export function requireDashboardAuth(request: Request, isHtml = false): Response | null {
  const expected = process.env.DASHBOARD_SECRET?.trim();
  if (!expected) {
    if (isLocalDev()) return null;
    return isHtml
      ? new Response("DASHBOARD_SECRET must be set to enable /dashboard in production.", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        })
      : Response.json(
          { error: "DASHBOARD_SECRET must be set to enable /dashboard in production." },
          { status: 503 },
        );
  }

  const provided = extractDashboardToken(request);
  if (provided && timingSafeMatch(provided, expected)) return null;

  const headers: Record<string, string> = {
    "www-authenticate": 'Basic realm="Fieldmade Store Ops"',
  };
  return isHtml
    ? new Response("Unauthorized", { status: 401, headers })
    : Response.json({ error: "Unauthorized" }, { status: 401, headers });
}

function isSameOriginRequest(request: Request): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite) return fetchSite === "same-origin" || fetchSite === "none";
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === (host ?? new URL(request.url).host);
  } catch {
    return false;
  }
}

export function requireDashboardMutation(request: Request): Response | null {
  const denied = requireDashboardAuth(request);
  if (denied) return denied;
  if (!isSameOriginRequest(request)) {
    return Response.json(
      { error: "Cross-site dashboard requests are not allowed." },
      { status: 403 },
    );
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(contentType)) {
    return Response.json({ error: "Dashboard updates require a JSON body." }, { status: 415 });
  }
  return null;
}
