import { ArrowRightIcon, ArrowUpRightIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { buildPages, getBuildPage } from "@/lib/build/data";
import { buildPath, canonicalAlternates, integrationPath } from "@/lib/geistdocs/canonical";
import { pageTitleMetadata } from "@/lib/geistdocs/metadata-title";
import { getRootLang } from "@/lib/geistdocs/root-params";
import { docsArticleStructuredData } from "@/lib/geistdocs/structured-data";
import { getSiteOrigin } from "@/lib/geistdocs/url";
import { logos } from "@/lib/integrations/logos";
import { translations } from "@/geistdocs";
import { Markdown } from "../../integrations/components/markdown";

const languages = Object.keys(translations);

export const generateStaticParams = () =>
  languages.flatMap((lang) => buildPages.map((page) => ({ lang, slug: page.slug })));

export const generateMetadata = async ({
  params,
}: PageProps<"/[lang]/build/[slug]">): Promise<Metadata> => {
  const { slug } = await params;
  const page = getBuildPage(slug);
  if (!page) {
    return {};
  }
  const titleMetadata = pageTitleMetadata(page.title);
  const canonicalPath = buildPath(page.slug);
  return {
    ...titleMetadata,
    description: page.description,
    alternates: canonicalAlternates(canonicalPath),
    openGraph: {
      ...titleMetadata.openGraph,
      description: page.description,
      type: "article",
      url: canonicalPath,
    },
    twitter: {
      ...titleMetadata.twitter,
      description: page.description,
      card: "summary_large_image",
    },
  };
};

const BuildPage = async ({ params }: PageProps<"/[lang]/build/[slug]">) => {
  const { slug } = await params;
  const page = getBuildPage(slug);

  if (!page) {
    notFound();
  }

  const lang = await getRootLang();
  const { integration } = page.channel;
  const ChannelLogo = logos[integration.logo];
  const pathname = buildPath(page.slug);

  return (
    <main className="mx-auto w-full max-w-[768px] px-4 pt-16 pb-32 sm:px-6">
      <JsonLd
        data={docsArticleStructuredData({
          breadcrumbs: [
            { name: "Home", pathname: "/" },
            { name: page.title, pathname },
          ],
          description: page.description,
          image: new URL(`${pathname}/opengraph-image`, getSiteOrigin()).href,
          lang,
          pathname,
          title: page.title,
        })}
      />

      <header className="flex flex-col gap-5 border-b pb-10">
        <span className="flex size-14 items-center justify-center rounded-xl border bg-background">
          <ChannelLogo aria-hidden className="size-7" height={28} width={28} />
        </span>
        <div className="flex flex-col gap-3">
          <span className="w-fit rounded-full border px-2.5 py-0.5 text-gray-900 text-xs">
            {page.useCase.name}
          </span>
          <h1 className="text-balance text-gray-1000 text-heading-32 sm:text-heading-40">
            {page.title}
          </h1>
          <p className="text-gray-900 text-lg">{page.description}</p>
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
          <Link
            className="inline-flex items-center gap-1 font-medium text-gray-1000 hover:underline hover:underline-offset-4"
            href="#step-1"
          >
            Start building
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Link>
          <Link
            className="inline-flex items-center gap-1 text-gray-900 transition-colors hover:text-gray-1000"
            href={integration.docsHref}
            prefetch={integration.docsHref.startsWith("/")}
          >
            {integration.name} channel docs
            <ArrowUpRightIcon aria-hidden className="size-3.5" />
          </Link>
        </div>
      </header>

      <section className="flex flex-col gap-4 border-b py-10">
        <p className="text-gray-900">{page.intro}</p>
        <h2 className="text-gray-1000 text-heading-20">Why {page.channel.label}</h2>
        <p className="text-gray-900">{page.channel.why}</p>
        <ul className="mt-2 grid gap-3 sm:grid-cols-2">
          {page.capabilities.map((capability) => (
            <li key={capability.title}>
              <Link
                className="flex h-full flex-col gap-2 rounded-lg border bg-background-100 p-4 transition-colors hover:border-gray-400 hover:bg-gray-100"
                href={capability.href}
                prefetch={true}
              >
                <span className="font-medium text-gray-1000 text-sm">{capability.title}</span>
                <span className="text-gray-900 text-sm leading-relaxed">{capability.body}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <ol className="flex flex-col">
        {page.steps.map((step, index) => (
          <li
            className="flex scroll-mt-20 flex-col gap-2 border-b py-10"
            id={`step-${index + 1}`}
            key={step.title}
          >
            <h2 className="flex items-baseline gap-3 text-gray-1000 text-heading-20">
              <span className="font-mono text-gray-800 text-sm">{index + 1}</span>
              {step.title}
            </h2>
            <Markdown>{step.markdown}</Markdown>
          </li>
        ))}
      </ol>

      {page.alternatives.length > 0 ? (
        <section className="flex flex-col gap-4 border-b py-10">
          <h2 className="text-gray-1000 text-heading-20">
            Other ways to reach customers on {page.channel.label}
          </h2>
          <p className="text-gray-900">
            The agent stays the same. Swap the channel file for another provider:
          </p>
          <ul className="grid gap-3 sm:grid-cols-2">
            {page.alternatives.map((alternative) => {
              const Logo = logos[alternative.logo];
              return (
                <li key={alternative.slug}>
                  <Link
                    className="flex h-full items-start gap-3 rounded-lg border bg-background-100 p-4 transition-colors hover:border-gray-400 hover:bg-gray-100"
                    href={integrationPath(alternative.slug)}
                    prefetch={true}
                  >
                    <Logo aria-hidden className="mt-0.5 size-5 shrink-0" height={20} width={20} />
                    <span className="flex flex-col gap-1">
                      <span className="font-medium text-gray-1000 text-sm">{alternative.name}</span>
                      <span className="text-gray-900 text-sm leading-relaxed">
                        {alternative.tagline}
                      </span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {page.siblings.length > 0 ? (
        <section className="flex flex-col gap-4 py-10">
          <h2 className="text-gray-1000 text-heading-20">
            Build a {page.useCase.name.toLowerCase()} on another channel
          </h2>
          <ul className="flex flex-col gap-2">
            {page.siblings.map((sibling) => (
              <li key={sibling.slug}>
                <Link
                  className="inline-flex items-center gap-1 text-gray-900 transition-colors hover:text-gray-1000"
                  href={buildPath(sibling.slug)}
                  prefetch={true}
                >
                  {sibling.title}
                  <ArrowRightIcon aria-hidden className="size-3.5" />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </main>
  );
};

export default BuildPage;
