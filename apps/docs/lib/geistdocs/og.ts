export interface OgImageMetadata {
  alt: string;
  height: number;
  url: string;
  width: number;
}

// Shared static OG image used across the site for now.
// app/[lang]/docs/[[...slug]]/page.tsx when ready.
export const staticOgImage = "https://ztwjwi3ssdvgx15d.public.blob.vercel-storage.com/og-image.jpg";

export const staticOgImageObject: OgImageMetadata = {
  url: staticOgImage,
  width: 1200,
  height: 630,
  alt: "eve – build AI agents that you own",
};

// Docs pages with a dedicated OG image, keyed by page slug. Paths are served
// from `public/` and resolve against the site's `metadataBase`.
const docsOgImages: Record<string, Omit<OgImageMetadata, "alt">> = {
  "use-cases": { url: "/og/docs-use-cases.png", width: 2400, height: 1260 },
  "patterns/ambient-listening": {
    url: "/og/docs-ambient-listening.png",
    width: 2400,
    height: 1260,
  },
  "patterns/software-factory": {
    url: "/og/docs-software-factory.png",
    width: 2400,
    height: 1260,
  },
};

/** Returns the OG image URL for a docs page, falling back to the shared image. */
export const docsOgImage = (slugs: readonly string[]): string =>
  docsOgImages[slugs.join("/")]?.url ?? staticOgImage;

/** Returns structured OG image metadata with dimensions and alt text for a docs page. */
export const docsOgImageObject = (slugs: readonly string[], alt?: string): OgImageMetadata => {
  const dedicated = docsOgImages[slugs.join("/")];
  if (dedicated) {
    return { ...dedicated, alt: alt ?? staticOgImageObject.alt };
  }
  return alt ? { ...staticOgImageObject, alt } : staticOgImageObject;
};
