/** The layout version of compiled bundles. It changes only when an eve release can no longer load bundles written by an earlier one. */
export const BUNDLE_FORMAT_VERSION = 1;

/** Thrown when a compiled bundle was written under a different `BUNDLE_FORMAT_VERSION` than this eve release loads. */
export class IncompatibleBundleFormatError extends Error {
  readonly actualVersion: number | undefined;
  readonly bundlePath?: string;
  readonly expectedVersion: number;

  constructor(input: {
    readonly actualVersion: number | undefined;
    readonly bundlePath?: string;
    readonly expectedVersion?: number;
  }) {
    const expectedVersion = input.expectedVersion ?? BUNDLE_FORMAT_VERSION;
    const location = input.bundlePath === undefined ? "compiled bundle" : `"${input.bundlePath}"`;
    super(
      `Incompatible eve bundle format in ${location} (found format ${input.actualVersion ?? "none"}, expected format ${expectedVersion}). Recompile the bundle with a matching eve version.`,
    );
    this.name = "IncompatibleBundleFormatError";
    this.actualVersion = input.actualVersion;
    this.expectedVersion = expectedVersion;
    if (input.bundlePath !== undefined) this.bundlePath = input.bundlePath;
  }
}

export function assertBundleFormatVersion(
  actualVersion: number | undefined,
  bundlePath?: string,
): void {
  if (actualVersion !== undefined && actualVersion !== BUNDLE_FORMAT_VERSION) {
    throw new IncompatibleBundleFormatError({ actualVersion, bundlePath });
  }
}
