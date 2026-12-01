export function appOrigin() {
  const configured = process.env.BETTER_AUTH_URL?.trim().replace(/\/$/, "");
  if (configured) {
    return configured;
  }

  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) {
    return `https://${vercelUrl}`;
  }

  return "http://localhost:3000";
}

/** A web-app settings URL, or a short instruction when no app origin is configured. */
export function appSettingsUrl(path: string, fallback: string) {
  const origin = process.env.BETTER_AUTH_URL?.trim().replace(/\/$/, "");
  return origin ? `${origin}${path}` : fallback;
}

export function internalHeaders() {
  const secret = process.env.INTERNAL_API_SECRET?.trim();
  if (!secret) {
    throw new Error("INTERNAL_API_SECRET is not configured");
  }

  return {
    authorization: `Bearer ${secret}`,
    "content-type": "application/json",
  };
}

/** Reads an authenticated internal endpoint, or undefined when it reports a failure. */
export async function internalGet<T>(path: string): Promise<T | undefined> {
  const response = await fetch(`${appOrigin()}${path}`, { headers: internalHeaders() });

  if (!response.ok) {
    return undefined;
  }

  return response.json() as Promise<T>;
}
