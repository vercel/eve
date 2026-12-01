export const NPM_PACKUMENT_URL = "https://registry.npmjs.org/eve";

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** @param {string} version e.g. "0.61.0" */
export function releaseTag(version) {
  if (!VERSION.test(version))
    throw new Error(`Release "${version}" must be a published eve version such as 0.61.0.`);
  return `eve@${version}`;
}

/** Local-world legs have durable work to probe only on runners with --keep-state (eve 0.83.1+). */
export function evalFlags(version) {
  const match = VERSION.exec(version);
  if (match === null) throw new Error(`"${version}" is not an x.y.z version.`);
  const [major, minor, patch] = match.slice(1).map(Number);
  return { keepState: major > 0 || minor > 83 || (minor === 83 && patch >= 1) };
}

/**
 * @param {string} version
 * @param {typeof fetch} [fetchImpl]
 */
export async function releasePublishedAt(version, fetchImpl = fetch) {
  const response = await fetchImpl(NPM_PACKUMENT_URL, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok)
    throw new Error(
      `npm registry request failed (${response.status}); cannot date the eve ${version} backfill.`,
    );
  const publishedAt = (await response.json())?.time?.[version];
  if (typeof publishedAt !== "string" || !Number.isFinite(Date.parse(publishedAt)))
    throw new Error(`npm has no publish time for eve ${version}; was it published?`);
  return new Date(publishedAt).toISOString();
}
