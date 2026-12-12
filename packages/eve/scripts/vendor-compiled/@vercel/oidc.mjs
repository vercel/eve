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
const oidcPackageRoot = realpathSync(
  (await findPackageJson("@vercel/oidc", packageRoot)).packageRoot,
);
const oidcDistRoot = join(oidcPackageRoot, "dist");
const joseEntryPath = realpathSync(require.resolve("jose"));

const SHARED_VERCEL_OIDC_ID = "\0eve-shared-vercel-oidc";
const OIDC_JOSE_SUBSET_ID = "\0eve-oidc-jose-subset";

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
  `  return (await import(${toImportPath(join(oidcDistRoot, "token-util.js"))})).getVercelToken(...args);`,
  `}`,
  `export async function verifyVercelOidcToken(...args) {`,
  `  return (await import(${toImportPath(join(oidcDistRoot, "verify-vercel-oidc-token.js"))})).verifyVercelOidcToken(...args);`,
  `}`,
  "",
].join("\n");

const sharedVercelOidcPlugin = {
  name: "eve-shared-vercel-oidc",
  resolveId(source, importer) {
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
  ],
};
