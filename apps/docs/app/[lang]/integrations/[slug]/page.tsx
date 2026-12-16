import { ArrowLeftIcon } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { canonicalAlternates, integrationPath } from "@/lib/geistdocs/canonical";
import { pageTitleMetadata } from "@/lib/geistdocs/metadata-title";
import { integrationStructuredData } from "@/lib/geistdocs/structured-data";
import { getSiteOrigin } from "@/lib/geistdocs/url";
import { buildConnectionInstall, buildConnectionSetup } from "@/lib/integrations/connection-setup";
import {
  getIntegration,
  integrations,
  protocolBadgeClassName,
  protocolLabel,
} from "@/lib/integrations/data";
import { logos } from "@/lib/integrations/logos";
import { translations } from "@/geistdocs";
import { Markdown } from "../components/markdown";
import { SetupTabs } from "../components/setup-tabs";
import { IntegrationDocsLink } from "./integration-docs-link";
import { RelatedResources } from "./related-resources";

const typeLabel = {
  channel: "Channel",
  connection: "Connection",
  extension: "Extension",
  instrumentation: "Instrumentation",
  memory: "Memory provider",
} as const;

const languages = Object.keys(translations);

export const generateStaticParams = () =>
  languages.flatMap((lang) =>
    integrations.map((integration) => ({ lang, slug: integration.slug })),
  );

export const generateMetadata = async ({
  params,
}: PageProps<"/[lang]/integrations/[slug]">): Promise<Metadata> => {
  const { slug } = await params;
  const integration = getIntegration(slug);
  if (!integration) {
    return {};
  }
  const title = `${integration.name} Integration`;
  const titleMetadata = pageTitleMetadata(title);
  const canonicalPath = integrationPath(integration.slug);
  return {
    ...titleMetadata,
    description: integration.tagline,
    alternates: canonicalAlternates(canonicalPath),
    openGraph: {
      ...titleMetadata.openGraph,
      description: integration.tagline,
      type: "website",
      url: canonicalPath,
    },
    twitter: {
      ...titleMetadata.twitter,
      description: integration.tagline,
      card: "summary_large_image",
    },
  };
};

const Section = ({
  id,
  title,
  children,
}: {
  id?: string;
  title: string;
  children: React.ReactNode;
}) => (
  <section className="flex flex-col gap-2 border-t py-8 first:border-t-0 first:pt-0" id={id}>
    <h2 className="text-gray-1000 text-heading-20">{title}</h2>
    {children}
  </section>
);

const IntegrationDetailPage = async ({ params }: PageProps<"/[lang]/integrations/[slug]">) => {
  const { slug } = await params;
  const integration = getIntegration(slug);

  if (!integration) {
    notFound();
  }

  const Logo = logos[integration.logo];

  const isConnection = Boolean(integration.connection);
  const install = isConnection ? buildConnectionInstall(integration) : (integration.install ?? "");
  const configure = integration.configure ?? "";
  const setup = isConnection ? buildConnectionSetup(integration) : null;

  return (
    <main className="mx-auto w-full max-w-[768px] px-4 pt-16 pb-32 sm:px-6">
      <JsonLd
        data={integrationStructuredData({
          description: integration.tagline,
          image: new URL(`${integrationPath(integration.slug)}/opengraph-image`, getSiteOrigin())
            .href,
          name: integration.name,
          pathname: integrationPath(integration.slug),
        })}
      />
      <Link
        className="inline-flex items-center gap-1.5 text-gray-800 text-sm transition-colors hover:text-gray-1000"
        href="/integrations"
        prefetch={true}
      >
        <ArrowLeftIcon className="size-3.5" />
        All integrations
      </Link>

      <header className="mt-8 flex flex-col gap-5 border-b pb-10">
        <span className="flex size-14 items-center justify-center rounded-xl border bg-background">
          <Logo aria-hidden className="size-7" height={28} width={28} />
        </span>
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-3">
            <h1 className="text-gray-1000 text-heading-32">{integration.name}</h1>
            <span className="rounded-full border px-2.5 py-0.5 text-gray-900 text-xs">
              {typeLabel[integration.type]}
            </span>
            {integration.badge ? (
              <span className="rounded-full bg-teal-100 px-2 py-0.5 font-medium text-teal-900 text-xs">
                {integration.badge}
              </span>
            ) : null}
            {integration.protocols?.map((protocol) => (
              <span
                className={`rounded-full px-2 py-0.5 font-medium text-xs ${protocolBadgeClassName[protocol]}`}
                key={protocol}
              >
                {protocolLabel[protocol]}
              </span>
            ))}
          </div>
          <p className="text-gray-900 text-lg">{integration.tagline}</p>
        </div>
        <IntegrationDocsLink
          href={integration.docsHref}
          integration={integration.slug}
          type={typeLabel[integration.type]}
        />
      </header>

      <div className="mt-10 flex flex-col">
        <Section title="Install">
          <Markdown analytics={{ integration: integration.slug, section: "install" }}>
            {install}
          </Markdown>
        </Section>
        <Section title="Quick start">
          {setup && integration.quickStart === undefined ? (
            <Suspense
              fallback={
                <Markdown>
                  {setup.variants[`${setup.protocols[0]}:${setup.authModes[0]}`] ?? ""}
                </Markdown>
              }
            >
              <SetupTabs
                analytics={{ integration: integration.slug, section: "quick_start" }}
                authModes={setup.authModes}
                protocols={setup.protocols}
                variants={setup.variants}
              />
            </Suspense>
          ) : (
            <Markdown analytics={{ integration: integration.slug, section: "quick_start" }}>
              {integration.quickStart ?? ""}
            </Markdown>
          )}
        </Section>
        <Section id="configure" title="Configure">
          {setup && integration.configure === undefined ? (
            <Suspense
              fallback={
                <Markdown>
                  {setup.configureVariants[`${setup.protocols[0]}:${setup.authModes[0]}`] ?? ""}
                </Markdown>
              }
            >
              <SetupTabs
                analytics={{ integration: integration.slug, section: "configure" }}
                authModes={setup.authModes}
                protocols={setup.protocols}
                variants={setup.configureVariants}
              />
            </Suspense>
          ) : (
            <Markdown analytics={{ integration: integration.slug, section: "configure" }}>
              {configure}
            </Markdown>
          )}
        </Section>
        {integration.relatedResources?.length ? (
          <Section id="related-resources" title="Related resources">
            <RelatedResources
              integration={integration.slug}
              resources={integration.relatedResources}
            />
          </Section>
        ) : null}
      </div>
    </main>
  );
};

export default IntegrationDetailPage;
