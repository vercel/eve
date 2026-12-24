/** HTTP methods allowed by {@link JustBashNetworkOptions.allowedMethods}. */
export type JustBashHttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "PATCH" | "OPTIONS";

/** Header transform applied at the fetch boundary in {@link JustBashNetworkOptions}. */
export interface JustBashRequestTransform {
  readonly headers: Readonly<Record<string, string>>;
}

/** Allowed URL prefix entry in {@link JustBashNetworkOptions.allowedUrlPrefixes}. */
export type JustBashAllowedUrlEntry =
  | string
  | {
      readonly transform?: readonly JustBashRequestTransform[];
      readonly url: string;
    };

/**
 * Network policy options for {@link JustBashSandboxCreateOptions.network}.
 * Pass `false` on `network` to disable network commands (`curl`, `wget`) altogether.
 */
export interface JustBashNetworkOptions {
  /** Allowed HTTP methods when an allow-list is configured. Defaults to `["GET", "HEAD"]`. */
  readonly allowedMethods?: readonly JustBashHttpMethod[];
  /** Allowed URL origin or origin+path prefixes, optionally with header transforms. */
  readonly allowedUrlPrefixes?: readonly JustBashAllowedUrlEntry[];
  /**
   * Allows unrestricted outbound HTTP requests across all URLs and methods.
   * Set to `false` (or pass `network: false`) to disable general internet access.
   */
  readonly dangerouslyAllowFullInternetAccess?: boolean;
  /** Rejects private/loopback IP addresses, including via DNS resolution checks. */
  readonly denyPrivateRanges?: boolean;
  /** Maximum number of HTTP redirects to follow. */
  readonly maxRedirects?: number;
  /** Maximum HTTP response body size in bytes. */
  readonly maxResponseSize?: number;
  /** Per-request HTTP timeout in milliseconds. */
  readonly timeoutMs?: number;
}
