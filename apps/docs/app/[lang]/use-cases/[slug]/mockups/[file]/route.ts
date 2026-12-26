import { buildPages } from "@/lib/build/data";
import { renderMockup } from "@/lib/build/mockups";
import { supportedLanguages } from "@/lib/geistdocs/languages";

export const generateStaticParams = () =>
  supportedLanguages.flatMap((lang) =>
    buildPages.flatMap((page) => page.mockups.map(({ file }) => ({ lang, slug: page.slug, file }))),
  );

/** A build page's chat mockup, prerendered to SVG so its text looks the same everywhere. */
export const GET = async (
  _request: Request,
  { params }: RouteContext<"/[lang]/use-cases/[slug]/mockups/[file]">,
) => {
  const { slug, file } = await params;
  const mockup = await renderMockup(slug, file);
  if (!mockup) {
    return new Response("Not found", { status: 404 });
  }
  return new Response(mockup.svg, { headers: { "Content-Type": "image/svg+xml" } });
};
