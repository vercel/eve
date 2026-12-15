import { getPublicPath } from "@vercel/geistdocs/config";
import { MobileDocsBar } from "@vercel/geistdocs/mobile-docs-bar";
import { createDocsPage, createPageActions } from "@vercel/geistdocs/pages/docs";
import type { MDXComponents } from "mdx/types";
import type { ReactNode } from "react";
import { EditOnGithubAction } from "@/components/geistdocs/edit-on-github";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { getMDXComponents } from "@/components/geistdocs/mdx-components";
import { DocsReadMore } from "@/components/geistdocs/read-more-section";
import { canonicalAlternates } from "@/lib/geistdocs/canonical";
import { config } from "@/lib/geistdocs/config";
import { defaultLanguage } from "@/lib/geistdocs/languages";
import { pageTitleMetadata } from "@/lib/geistdocs/metadata-title";
import { docsOgImage, docsOgImageObject } from "@/lib/geistdocs/og";
import { resolveDocsPageTitle } from "@/lib/geistdocs/page-title";
import { geistdocsSource } from "@/lib/geistdocs/source";
import { docsArticleStructuredData, docsBreadcrumbs } from "@/lib/geistdocs/structured-data";
import { getSiteOrigin } from "@/lib/geistdocs/url";

type DocsPageEntry = NonNullable<ReturnType<typeof geistdocsSource.source.getPage>>;

const getLastModified = (data: unknown): Date | undefined => {
  if (!data || typeof data !== "object" || !("lastModified" in data)) return;
  return data.lastModified instanceof Date ? data.lastModified : undefined;
};

const resolveTitle = (page: DocsPageEntry): string => {
  const title = resolveDocsPageTitle({ pageTitle: page.data.title, pageUrl: page.url });
  if (!title) throw new Error(`Missing title for docs page ${page.url}`);
  return title;
};

const DocsStructuredData = ({ page }: { page: DocsPageEntry }) => {
  const lang = page.locale ?? defaultLanguage;
  const title = resolveTitle(page);
  const pathname = getPublicPath(page.url, config.basePath);
  const data = docsArticleStructuredData({
    breadcrumbs: docsBreadcrumbs({
      pageUrl: pathname,
      title,
      tree: geistdocsSource.source.getPageTree(lang),
    }),
    dateModified: getLastModified(page.data),
    description: page.data.description,
    image: new URL(docsOgImage(page.slugs), getSiteOrigin()).href,
    lang,
    pathname,
    title,
  });
  return <JsonLd data={data} />;
};

const docsPage = createDocsPage({
  config,
  pageActions: createPageActions({
    config,
    getExtraActions: ({ page }) =>
      page.path ? [<EditOnGithubAction key="edit-source" path={page.path} />] : [],
  }),
  mdx: ({ link, page, source }) => {
    const components: MDXComponents = {
      wrapper: ({ children }: { children?: ReactNode }) => (
        <>
          {children}
          <DocsReadMore page={page} source={source} />
        </>
      ),
    };
    if (link) components.a = link;
    return getMDXComponents(components);
  },
  metadata: ({ metadata, page }) => {
    const resolvedTitle = resolveTitle(page);
    const titleMetadata = pageTitleMetadata(resolvedTitle);
    const pathname = getPublicPath(page.url, config.basePath);
    const ogImage = docsOgImageObject(page.slugs, resolvedTitle);
    const description = page.data.description;

    const openGraph: NonNullable<typeof metadata.openGraph> = {
      ...metadata.openGraph,
      ...titleMetadata.openGraph,
      type: "article",
      url: pathname,
      // Override with the static OG image for now. To restore dynamic per-page
      // OG generation, swap the line below back to:
      // images: geistdocsSource.getPageImage(page).url,
      images: [ogImage],
    };
    const twitter: NonNullable<typeof metadata.twitter> = {
      ...metadata.twitter,
      ...titleMetadata.twitter,
      card: "summary_large_image",
      images: [ogImage],
    };
    if (description) {
      openGraph.description = description;
      twitter.description = description;
    }

    return {
      ...metadata,
      ...titleMetadata,
      metadataBase: new URL(getSiteOrigin()),
      alternates: canonicalAlternates(pathname, metadata.alternates),
      openGraph,
      twitter,
    };
  },
  source: geistdocsSource,
  tableOfContentPopover: {
    enabled: false,
  },
  renderTop: ({ data, page }) => (
    <>
      <DocsStructuredData page={page} />
      <MobileDocsBar toc={data.toc} />
    </>
  ),
});

export default docsPage.Page;
export const generateStaticParams = docsPage.generateStaticParams;
export const generateMetadata = docsPage.generateMetadata;
