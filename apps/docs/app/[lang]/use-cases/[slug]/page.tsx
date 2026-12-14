import { ArrowRightIcon, ArrowUpRightIcon } from "lucide-react";
import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { type BuildMockup, type BuildPage, buildPages, getBuildPage } from "@/lib/build/data";
import { mockupAlt, mockupSrc, renderMockup } from "@/lib/build/mockups";
import { templateImages } from "@/lib/build/template-images";
import { loadHighlightExcerpts } from "@/lib/build/template-source";
import { canonicalAlternates, integrationPath, useCasePath } from "@/lib/geistdocs/canonical";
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
}: PageProps<"/[lang]/use-cases/[slug]">): Promise<Metadata> => {
  const { slug } = await params;
  const page = getBuildPage(slug);
  if (!page) {
    return {};
  }
  const titleMetadata = pageTitleMetadata(page.title);
  const canonicalPath = useCasePath(page.slug);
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

/** Prerenders every mockup on the page, for the image sizes. */
const renderMockups = async (page: BuildPage) => {
  const entries = await Promise.all(
    page.mockups.map(async ({ file }) => {
      const rendered = await renderMockup(page.slug, file);
      if (!rendered) {
        throw new Error(`Mockup "${file}" on build page "${page.slug}" did not render.`);
      }
      return [file, rendered] as const;
    }),
  );
  return new Map(entries);
};

/** A chat mockup, prerendered to SVG by the page's mockup route. */
const MockupImage = ({
  className,
  loading = "lazy",
  mockup,
  page,
  rendered,
  sizes,
}: {
  className: string;
  loading?: "eager" | "lazy";
  mockup: BuildMockup;
  page: BuildPage;
  rendered: Awaited<ReturnType<typeof renderMockups>>;
  sizes: string;
}) => {
  const size = rendered.get(mockup.file);
  return (
    <Image
      alt={mockupAlt(mockup)}
      className={`h-auto ${className}`}
      height={size?.height}
      loading={loading}
      sizes={sizes}
      src={mockupSrc(page, mockup.file)}
      unoptimized
      width={size?.width}
    />
  );
};

/** Inline `**bold**` in a demo step, the only markup the README's steps use. */
const withBold = (text: string) =>
  text
    .split(/\*\*(.+?)\*\*/)
    .map((part, index) => (index % 2 ? <strong key={index}>{part}</strong> : part));

/**
 * A demo step's body: paragraphs, `> ` quotes for example messages, and bold.
 * Rendered by hand rather than as Markdown so example emails stay plain text.
 */
const DemoBody = ({ children }: { children: string }) => (
  <div className="flex flex-col gap-3 text-gray-900 text-sm leading-relaxed">
    {children.split("\n\n").map((block) =>
      block.startsWith("> ") ? (
        <blockquote className="border-l-2 pl-3 text-gray-1000" key={block}>
          {withBold(block.slice(2))}
        </blockquote>
      ) : (
        <p key={block}>{withBold(block)}</p>
      ),
    )}
  </div>
);

const requireImage = (key: string) => {
  const image = templateImages[key];
  if (!image) {
    throw new Error(`Template image "${key}" is not registered in lib/build/template-images.ts.`);
  }
  return image;
};

const SectionHeading = ({ children }: { children: React.ReactNode }) => (
  <h2 className="text-gray-1000 text-heading-24">{children}</h2>
);

const DeployWithVercelButton = ({ href }: { href: string }) => (
  <a
    className="inline-flex w-fit items-center gap-2 rounded-full bg-gray-1000 px-4 py-2 font-medium text-background-100 text-sm transition-colors hover:bg-gray-900"
    href={href}
    rel="noreferrer"
    target="_blank"
  >
    <svg aria-hidden className="size-3.5 shrink-0 fill-current" viewBox="0 0 76 65">
      <path d="M37.5274 0L75.0548 65H0L37.5274 0Z" />
    </svg>
    Deploy with Vercel
  </a>
);

const BuildPage = async ({ params }: PageProps<"/[lang]/use-cases/[slug]">) => {
  const { slug } = await params;
  const page = getBuildPage(slug);

  if (!page) {
    notFound();
  }

  const lang = await getRootLang();
  const excerpts = await loadHighlightExcerpts(page.template.path, page.highlights);
  const pathname = useCasePath(page.slug);
  const mockups = await renderMockups(page);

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

      <header className="flex flex-col gap-5 pb-10">
        <span className="flex gap-2">
          {page.channels.map((channel) => {
            const ChannelLogo = logos[channel.integration.logo];
            return (
              <span
                className="flex size-14 items-center justify-center rounded-xl border bg-background"
                key={channel.slug}
              >
                <ChannelLogo aria-hidden className="size-7" height={28} width={28} />
              </span>
            );
          })}
        </span>
        <div className="flex flex-col gap-3">
          <span className="w-fit rounded-full border px-2.5 py-0.5 text-gray-900 text-xs">
            {page.useCase.name} template
          </span>
          <h1 className="text-balance text-gray-1000 text-heading-32 sm:text-heading-40">
            {page.title}
          </h1>
          <p className="text-gray-900 text-lg">{page.description}</p>
        </div>
        {page.deployUrl ? (
          <div className="flex flex-wrap items-center gap-3">
            <DeployWithVercelButton href={page.deployUrl} />
            <a
              className="inline-flex items-center gap-1 rounded-full border px-4 py-2 font-medium text-gray-1000 text-sm transition-colors hover:bg-gray-100"
              href={page.template.sourceUrl}
              rel="noreferrer"
              target="_blank"
            >
              View source
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </a>
          </div>
        ) : null}
        <Markdown>{`\`\`\`bash\n${page.quickstart}\n\`\`\``}</Markdown>
        <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
          <Link
            className="inline-flex items-center gap-1 font-medium text-gray-1000 hover:underline hover:underline-offset-4"
            href="#get-started"
          >
            Full setup guide
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Link>
          {page.deployUrl ? null : (
            <a
              className="inline-flex items-center gap-1 text-gray-900 transition-colors hover:text-gray-1000"
              href={page.template.sourceUrl}
              rel="noreferrer"
              target="_blank"
            >
              View source
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </a>
          )}
          {page.channels.map(({ integration }) => (
            <Link
              className="inline-flex items-center gap-1 text-gray-900 transition-colors hover:text-gray-1000"
              href={integration.docsHref}
              key={integration.slug}
              prefetch={integration.docsHref.startsWith("/")}
            >
              {integration.name} channel docs
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </Link>
          ))}
        </div>
      </header>

      <div className="-mx-4 flex snap-x snap-mandatory gap-6 overflow-x-auto px-4 pb-2 sm:-mx-6 sm:px-6 md:mx-0 md:justify-between md:gap-0 md:overflow-visible md:px-0">
        {page.hero.map((item) => (
          <figure
            className="flex shrink-0 snap-center flex-col items-center gap-3"
            key={item.caption}
          >
            <MockupImage
              className="w-[224px] drop-shadow-xl"
              loading="eager"
              mockup={item.mockup}
              page={page}
              rendered={mockups}
              sizes="224px"
            />
            <figcaption className="font-medium text-gray-1000 text-sm">{item.caption}</figcaption>
          </figure>
        ))}
      </div>

      <section className="flex flex-col gap-4 border-b py-10">
        <p className="text-gray-900">{page.intro}</p>
        <h2 className="text-gray-1000 text-heading-20">Why {page.channel.label}</h2>
        <p className="text-gray-900">{page.channel.why}</p>
      </section>

      <section className="flex flex-col gap-6 border-b py-10" id="try-it">
        <SectionHeading>Try it</SectionHeading>
        <p className="text-gray-900">
          The template comes with a demo CRM and support dashboard, so you can test these
          conversations as soon as you deploy.
        </p>
        <ol className="flex flex-col gap-10 sm:gap-12">
          {page.demo.map((step, index) => (
            <li
              className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_300px] sm:items-center sm:gap-10"
              key={step.title}
            >
              <div className="flex flex-col gap-2">
                <h3 className="flex items-baseline gap-3 font-medium text-gray-1000">
                  <span className="font-mono text-gray-800 text-sm">{index + 1}</span>
                  {step.title}
                </h3>
                <DemoBody>{step.body}</DemoBody>
              </div>
              {"mockup" in step ? (
                <MockupImage
                  className="w-full max-w-[320px] justify-self-center sm:max-w-none"
                  mockup={step.mockup}
                  page={page}
                  rendered={mockups}
                  sizes="(min-width: 640px) 300px, 100vw"
                />
              ) : (
                <Image
                  alt={step.imageAlt}
                  className="h-auto w-full rounded-lg border"
                  sizes="(min-width: 640px) 300px, 100vw"
                  src={requireImage(step.image)}
                />
              )}
            </li>
          ))}
        </ol>
      </section>

      <section className="flex flex-col gap-6 border-b py-10" id="how-it-works">
        <SectionHeading>How it works</SectionHeading>
        {page.highlights.map((highlight, index) => (
          <div className="flex flex-col gap-2" key={highlight.title}>
            <h3 className="font-medium text-gray-1000">{highlight.title}</h3>
            <Markdown>{`${highlight.body} [Learn more](${highlight.href})`}</Markdown>
            <Markdown>{`\`\`\`ts\n// ${highlight.file}\n${excerpts[index]}\n\`\`\``}</Markdown>
          </div>
        ))}
      </section>

      <section className="flex scroll-mt-20 flex-col border-b pt-10" id="get-started">
        <SectionHeading>Get started</SectionHeading>
        {page.deployUrl ? (
          <div className="mt-4 flex flex-col gap-3 rounded-lg border bg-background-100 p-5 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-gray-900 text-sm">
              Deploy the pre-wired {page.channel.label} template to Vercel in one click, or follow
              the local setup steps below.
            </p>
            <span className="shrink-0">
              <DeployWithVercelButton href={page.deployUrl} />
            </span>
          </div>
        ) : null}
        <ol className="flex flex-col">
          {page.steps.map((step, index) => (
            <li
              className="flex flex-col gap-2 border-b py-8 last:border-b-0"
              id={`step-${index + 1}`}
              key={step.title}
            >
              <h3 className="flex items-baseline gap-3 text-gray-1000 text-heading-20">
                <span className="font-mono text-gray-800 text-sm">{index + 1}</span>
                {step.title}
              </h3>
              <Markdown>{step.markdown}</Markdown>
            </li>
          ))}
        </ol>
      </section>

      <section className="flex flex-col gap-2 border-b py-10" id="make-it-yours">
        <SectionHeading>Make it yours</SectionHeading>
        <p className="text-gray-900">
          The demo store and helpdesk sit behind small adapters, so the agent itself stays the same
          when you connect your own systems.
        </p>
        <Markdown>{page.customize.map((item) => `- ${item}`).join("\n")}</Markdown>
      </section>

      {page.alternatives.length > 0 ? (
        <section className="flex flex-col gap-4 border-b py-10">
          <h2 className="text-gray-1000 text-heading-20">Other {page.channel.label} providers</h2>
          <p className="text-gray-900">
            Keep the agent implementation the same, but use a different provider for{" "}
            {page.channel.label}:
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
                  href={useCasePath(sibling.slug)}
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
