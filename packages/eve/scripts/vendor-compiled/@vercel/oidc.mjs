import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { findPackageJson, loadDeclaration } from "../_shared.mjs";

const require = createRequire(import.meta.url);
const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));
const wrapperEntry = fileURLToPath(
  new URL("./entries/@vercel/oidc.mjs", new URL("../", import.meta.url)),
);
const cliRefreshEntry = fileURLToPath(
  new URL("./entries/@vercel/oidc-cli-refresh.mjs", new URL("../", import.meta.url)),
);
const oidcPackageRoot = realpathSync(
  (await findPackageJson("@vercel/oidc", packageRoot)).packageRoot,
);
const oidcDistRoot = join(oidcPackageRoot, "dist");
const joseEntryPath = realpathSync(require.resolve("jose"));

const SHARED_VERCEL_OIDC_ID = "\0eve-shared-vercel-oidc";
const OIDC_JOSE_SUBSET_ID = "\0eve-oidc-jose-subset";
const CLI_REFRESH_SPECIFIER = "#compiled/@vercel/oidc/cli-refresh.js";

function toImportPath(filePath) {
  return JSON.stringify(filePath.replaceAll("\\", "/"));
}

const oidcJoseSubsetSource = `export { createRemoteJWKSet, jwtVerify } from ${toImportPath(joseEntryPath)};\n`;

const sharedVercelOidcSource = [
  `export { AccessTokenMissingError, RefreshAccessTokenFailedError } from ${toImportPath(join(oidcDistRoot, "auth-errors.js"))};`,
  `export { exchangeVercelOidcToken } from ${toImportPath(join(oidcDistRoot, "exchange-vercel-oidc-token.js"))};`,
  `export { getContext } from ${toImportPath(join(oidcDistRoot, "get-context.js"))};`,
  `export { getVercelOidcToken } from ${toImportPath(join(oidcDistRoot, "get-vercel-oidc-token-with-refresh.js"))};`,
  `export { getVercelOidcTokenSync } from ${toImportPath(join(oidcDistRoot, "get-vercel-oidc-token-sync.js"))};`,
  `export async function getVercelToken(...args) {`,
  `  return (await import(${JSON.stringify(CLI_REFRESH_SPECIFIER)})).getVercelToken(...args);`,
  `}`,
  `export async function verifyVercelOidcToken(...args) {`,
  `  return (await import(${toImportPath(join(oidcDistRoot, "verify-vercel-oidc-token.js"))})).verifyVercelOidcToken(...args);`,
  `}`,
  "",
].join("\n");

const EAGER_TOKEN_REFRESH_BLOCK = [
  "    const [{ getTokenPayload, isExpired }, { refreshToken }] = await Promise.all([",
  '      await import("./token-util.js"),',
  '      await import("./token.js")',
  "    ]);",
  "    if (!token || isExpired(getTokenPayload(token), options?.expirationBufferMs)) {",
  "      await refreshToken(options);",
  "      token = (0, import_get_vercel_oidc_token_sync.getVercelOidcTokenSync)();",
  "    }",
].join("\n");

const LAZY_TOKEN_REFRESH_BLOCK = [
  "    const isTokenExpired = (rawToken, bufferMs = 0) => {",
  '      const parts = rawToken.split(".");',
  "      if (parts.length !== 3) {",
  '        throw new import_token_error.VercelOidcTokenError("Invalid token.");',
  "      }",
  '      const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");',
  '      const padded = base64.padEnd(base64.length + (4 - base64.length % 4) % 4, "=");',
  '      const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));',
  "      return payload.exp * 1e3 < Date.now() + bufferMs;",
  "    };",
  "    if (!token || isTokenExpired(token, options?.expirationBufferMs)) {",
  `      const { refreshToken } = await import(${JSON.stringify(CLI_REFRESH_SPECIFIER)});`,
  "      await refreshToken(options);",
  "      token = (0, import_get_vercel_oidc_token_sync.getVercelOidcTokenSync)();",
  "    }",
].join("\n");

const sharedVercelOidcPlugin = {
  name: "eve-shared-vercel-oidc",
  resolveId(source, importer) {
    if (source === CLI_REFRESH_SPECIFIER) {
      return { id: CLI_REFRESH_SPECIFIER, external: true };
    }
    if (source === "@vercel/oidc/dist/token-util.js") {
      return join(oidcDistRoot, "token-util.js");
    }
    if (source === "@vercel/oidc/dist/token.js") {
      return join(oidcDistRoot, "token.js");
    }
    if (source === "@vercel/oidc" && importer !== SHARED_VERCEL_OIDC_ID) {
      return SHARED_VERCEL_OIDC_ID;
    }
    if (
      source === "jose" &&
      typeof importer === "string" &&
      importer.replaceAll("\\", "/").includes("/@vercel/oidc/dist/")
    ) {
      return OIDC_JOSE_SUBSET_ID;
    }
    return null;
  },
  load(id) {
    if (id === SHARED_VERCEL_OIDC_ID) {
      return sharedVercelOidcSource;
    }
    if (id === OIDC_JOSE_SUBSET_ID) {
      return oidcJoseSubsetSource;
    }
    return null;
  },
  transform(source, id) {
    if (
      !id.replaceAll("\\", "/").endsWith("/@vercel/oidc/dist/get-vercel-oidc-token-with-refresh.js")
    ) {
      return undefined;
    }
    if (!source.includes(EAGER_TOKEN_REFRESH_BLOCK)) {
      throw new Error(`Failed to find the lazy token refresh block in @vercel/oidc at ${id}.`);
    }
    return {
      code: source.replace(EAGER_TOKEN_REFRESH_BLOCK, LAZY_TOKEN_REFRESH_BLOCK),
      map: null,
    };
  },
};

export default {
  packageName: "@vercel/oidc",
  compiledPath: "@vercel/oidc",
  plugins: [sharedVercelOidcPlugin],
  entries: [
    {
      input: wrapperEntry,
      outputPath: "index",
      declaration: await loadDeclaration("@vercel/oidc.d.ts"),
    },
    {
      input: cliRefreshEntry,
      outputPath: "cli-refresh",
    },
  ],
};
