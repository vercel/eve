import { EVE_HEALTH_ROUTE_PATH, EVE_INFO_ROUTE_PATH } from "#protocol/routes.js";
import { AgentInfoResponseError } from "#client/agent-info-error.js";
import { HealthResponseError } from "#client/health-response-error.js";
import { HealthResultSchema } from "#client/health-schema.js";
import { encodeBasicCredentials } from "#shared/basic-auth.js";
import {
  AgentInfoResultSchema,
  describeAgentInfoVersionMismatch,
} from "#client/agent-info-schema.js";
import { ClientError } from "#client/client-error.js";
import { ClientSessions } from "#client/sessions.js";
import { createClientUrl } from "#client/url.js";
import type {
  AgentInfoResult,
  ClientAuth,
  ClientCredentialsPolicy,
  ClientOptions,
  ClientRedirectPolicy,
  HeadersValue,
  HealthResult,
  TokenValue,
} from "#client/types.js";
import { VERCEL_TRUSTED_OIDC_IDP_TOKEN_HEADER } from "#client/types.js";

/**
 * HTTP client for talking to a deployed eve agent.
 *
 * A single client is bound to one base URL and auth configuration. Its
 * `sessions` collection can create or attach many independent fixed session
 * handles.
 */
export class Client {
  readonly #auth: ClientAuth | undefined;
  readonly #headers: HeadersValue | undefined;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch | undefined;
  readonly #redirect: ClientRedirectPolicy;
  readonly #credentials: ClientCredentialsPolicy | undefined;
  /** Explicit create/attach surface for ID-addressed sessions. */
  readonly sessions: ClientSessions;

  constructor(options: ClientOptions) {
    this.#baseUrl = options.baseUrl;
    this.#auth = options.auth;
    this.#headers = options.headers;
    this.#fetch = options.fetch;
    this.#redirect = options.redirect ?? "error";
    this.#credentials = options.credentials;
    this.sessions = new ClientSessions({
      baseUrl: this.#baseUrl,
      credentials: this.#credentials,
      fetch: this.#fetch,
      redirect: this.#redirect,
      resolveHeaders: (perRequest) => this.#resolveHeaders(perRequest),
    });
  }

  /**
   * Checks the health of the eve agent server.
   *
   * @throws {ClientError} If the server returns a non-successful status.
   */
  async health(): Promise<HealthResult> {
    const response = await this.fetch(EVE_HEALTH_ROUTE_PATH);

    if (!response.ok) {
      const body = await response.text();
      throw new ClientError(response.status, body, response.headers);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new HealthResponseError();
    }

    const result = HealthResultSchema.safeParse(payload);
    if (!result.success) {
      throw new HealthResponseError(
        result.error.issues.slice(0, 5).map((issue) => {
          const path = issue.path.join(".");
          return path.length === 0 ? issue.message : `${path}: ${issue.message}`;
        }),
      );
    }
    return result.data;
  }

  /**
   * Fetches the agent inspection payload from `GET /eve/v1/info`.
   *
   * The dev TUI uses it to render its startup header. Remote deployments
   * require whatever auth the info route accepts, which defaults to Vercel
   * OIDC outside local development.
   *
   * @throws {ClientError} If the server returns a non-successful status.
   * @throws {AgentInfoResponseError} If an authorized response carries a body
   * that is not a recognized agent-info payload (not JSON, another agent-info
   * version, or a mismatched shape). Unknown fields are ignored and unknown
   * enum values read as `"unrecognized"`. Inspection is best-effort: a working
   * connection does not depend on this route, so connection probes treat this
   * distinctly from a failed request.
   */
  async info(options: { readonly signal?: AbortSignal } = {}): Promise<AgentInfoResult> {
    const response = await this.fetch(EVE_INFO_ROUTE_PATH, options);

    if (!response.ok) {
      const body = await response.text();
      throw new ClientError(response.status, body, response.headers);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new AgentInfoResponseError();
    }

    const versionMismatch = describeAgentInfoVersionMismatch(payload);
    if (versionMismatch !== undefined) throw new AgentInfoResponseError([versionMismatch]);

    const result = AgentInfoResultSchema.safeParse(payload);
    if (!result.success) {
      throw new AgentInfoResponseError(
        result.error.issues.slice(0, 5).map((issue) => {
          const path = issue.path.join(".");
          return path.length === 0 ? issue.message : `${path}: ${issue.message}`;
        }),
      );
    }

    return result.data;
  }

  /**
   * Performs an authenticated fetch against a path on this eve target.
   *
   * This is the raw escape hatch for framework-owned routes (for example
   * channel ingress or dev-only schedule dispatch) while preserving the same
   * auth/header cascade used by {@link health}, {@link info}, and sessions.
   * `init.credentials` overrides the client default; `init.redirect` does not.
   */
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const url = createClientUrl(this.#baseUrl, path);
    const headers = await this.#resolveHeaders(headersInitToRecord(init.headers));
    const fetchImpl: typeof fetch = this.#fetch ?? ((input, init) => globalThis.fetch(input, init));
    return await fetchImpl(url, {
      ...init,
      headers,
      credentials: init.credentials ?? this.#credentials,
      redirect: this.#redirect,
    });
  }

  async #resolveHeaders(perRequest?: Readonly<Record<string, string>>): Promise<Headers> {
    const headers = new Headers();
    const [baseHeaders, authHeaders] = await Promise.all([
      resolveHeadersValue(this.#headers),
      this.#resolveAuthHeaders(),
    ]);

    for (const [key, value] of Object.entries(baseHeaders)) {
      headers.set(key, value);
    }

    for (const [key, value] of Object.entries(authHeaders)) {
      headers.set(key, value);
    }

    if (perRequest) {
      for (const [key, value] of Object.entries(perRequest)) {
        headers.set(key, value);
      }
    }

    return headers;
  }

  async #resolveAuthHeaders(): Promise<Readonly<Record<string, string>>> {
    const auth = this.#auth;
    if (!auth) return {};

    if ("vercelOidc" in auth) {
      const token = (await resolveTokenValue(auth.vercelOidc.token)).trim();
      if (token.length === 0) return {};
      return {
        authorization: `Bearer ${token}`,
        [VERCEL_TRUSTED_OIDC_IDP_TOKEN_HEADER]: token,
      };
    }

    if ("bearer" in auth) {
      const token = (await resolveTokenValue(auth.bearer)).trim();
      return token.length === 0 ? {} : { authorization: `Bearer ${token}` };
    }

    if ("basic" in auth) {
      const password = await resolveTokenValue(auth.basic.password);
      return {
        authorization: `Basic ${encodeBasicCredentials(auth.basic.username, password)}`,
      };
    }

    return {};
  }
}

async function resolveTokenValue(value: TokenValue): Promise<string> {
  return typeof value === "function" ? value() : value;
}

async function resolveHeadersValue(
  value: HeadersValue | undefined,
): Promise<Readonly<Record<string, string>>> {
  if (value === undefined) {
    return {};
  }

  return typeof value === "function" ? await value() : value;
}

function headersInitToRecord(
  headers: RequestInit["headers"] | undefined,
): Readonly<Record<string, string>> {
  if (headers === undefined) return {};
  return Object.fromEntries(new Headers(headers).entries());
}
