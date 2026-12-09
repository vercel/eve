import { resolvedCoreHost } from "#execution/core-host.js";

export function buildPackageUserAgent(): string {
  return resolvedCoreHost().telemetry.packageUserAgent();
}

function joinUserAgentProducts(...products: (string | null | undefined)[]): string {
  return products.filter(Boolean).join(" ");
}

export function appendUserAgentProduct(headers: Headers, product: string): Headers {
  const existing = headers.get("user-agent");
  if (existing?.split(/\s+/).includes(product)) return headers;
  headers.set("user-agent", joinUserAgentProducts(existing, product));
  return headers;
}

export function appendPackageUserAgent(headers: Headers): Headers {
  return appendUserAgentProduct(headers, buildPackageUserAgent());
}

export function withPackageUserAgent(inner?: typeof globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => {
    const headers = new Headers(
      init?.headers ??
        (typeof input === "object" && "headers" in input ? (input as Request).headers : undefined),
    );
    appendPackageUserAgent(headers);
    return (inner ?? globalThis.fetch)(input, { ...init, headers });
  };
}
