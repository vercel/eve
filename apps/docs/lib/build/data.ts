import { z } from "zod";
import { getIntegration, type Integration } from "@/lib/integrations/data";
import useCasesJson from "./use-cases.json";

/**
 * Programmatic "Build X with eve" landing pages. `use-cases.json` declares each
 * use case once, with the template it showcases and the channels it can run on;
 * every use case × channel pair becomes one page at `/build/<use-case>-<channel>`.
 * Channel setup is read from the integration gallery and code highlights are
 * read from the template's source, so a page never drifts from either.
 *
 * Copy may use `{channel}` for the channel label.
 */

const integrationSetupSection = z.enum(["install", "quickStart", "configure"]);
type IntegrationSetupSection = z.infer<typeof integrationSetupSection>;

const stepSchema = z.union([
  z.strictObject({ title: z.string().min(1), markdown: z.string().min(1) }),
  z.strictObject({
    title: z.string().min(1),
    fromIntegration: z.array(integrationSetupSection).min(1),
  }),
]);

const slugSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

const useCasesSchema = z.strictObject({
  useCases: z
    .array(
      z.strictObject({
        slug: slugSchema,
        name: z.string().min(1),
        title: z.string().includes("{channel}"),
        description: z.string().min(1),
        intro: z.string().min(1),
        template: z.strictObject({
          name: z.string().min(1),
          path: z.string().regex(/^apps\/templates\/[a-z0-9-]+$/),
          image: z.string().min(1),
          imageAlt: z.string().min(1),
        }),
        demo: z.array(
          z.strictObject({
            title: z.string().min(1),
            body: z.string().min(1),
            image: z.string().min(1),
            imageAlt: z.string().min(1),
          }),
        ),
        highlights: z.array(
          z.strictObject({
            title: z.string().min(1),
            body: z.string().min(1),
            href: z.string().startsWith("/"),
            file: z.string().min(1),
            start: z.string().min(1),
            end: z.string().min(1),
          }),
        ),
        steps: z.array(stepSchema).min(1),
        customize: z.array(z.string().min(1)),
        channels: z
          .array(
            z.strictObject({
              slug: slugSchema,
              label: z.string().min(1),
              integration: z.string().min(1),
              why: z.string().min(1),
              alternatives: z.array(z.string().min(1)),
            }),
          )
          .min(1),
      }),
    )
    .min(1),
});

type UseCaseData = z.infer<typeof useCasesSchema>["useCases"][number];

export type BuildDemoStep = UseCaseData["demo"][number];

/** A code excerpt from the template, located by its first and last lines. */
export type BuildHighlight = UseCaseData["highlights"][number];

export interface BuildStep {
  title: string;
  markdown: string;
}

export interface BuildTemplate {
  name: string;
  /** Repository-relative template directory, such as `apps/templates/x`. */
  path: string;
  image: string;
  imageAlt: string;
  sourceUrl: string;
  degitSource: string;
}

export interface BuildPage {
  /** URL slug: `<use-case>-<channel>`. */
  slug: string;
  title: string;
  description: string;
  intro: string;
  useCase: { slug: string; name: string };
  channel: { slug: string; label: string; why: string; integration: Integration };
  template: BuildTemplate;
  demo: BuildDemoStep[];
  highlights: BuildHighlight[];
  steps: BuildStep[];
  customize: string[];
  /** Other providers for the same channel, shown as related integrations. */
  alternatives: Integration[];
  /** The same use case on its other channels. */
  siblings: Array<{ slug: string; label: string; title: string }>;
}

const repository = "vercel/eve";

const requireChannelIntegration = (slug: string, page: string): Integration => {
  const integration = getIntegration(slug);
  if (integration?.type !== "channel") {
    throw new Error(`Build page "${page}" references unknown channel integration "${slug}".`);
  }
  return integration;
};

const integrationSection = (
  integration: Integration,
  section: IntegrationSetupSection,
  page: string,
): string => {
  const markdown = integration[section];
  if (!markdown) {
    throw new Error(
      `Build page "${page}" needs the "${section}" section of integration "${integration.slug}".`,
    );
  }
  return markdown;
};

/**
 * Returns the lines of `source` from the first line containing `start` through
 * the next line whose trimmed text equals `end`, without their shared indentation.
 */
export const extractExcerpt = (source: string, start: string, end: string): string => {
  const lines = source.split("\n");
  const first = lines.findIndex((line) => line.includes(start));
  if (first === -1) {
    throw new Error(`Template excerpt start not found: ${start}`);
  }
  const last = lines.findIndex((line, index) => index >= first && line.trim() === end.trim());
  if (last === -1) {
    throw new Error(`Template excerpt end not found after "${start}": ${end}`);
  }
  const excerpt = lines.slice(first, last + 1);
  const indent = Math.min(
    ...excerpt.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length),
  );
  return excerpt.map((line) => line.slice(indent)).join("\n");
};

const templateOf = ({ name, path, image, imageAlt }: UseCaseData["template"]): BuildTemplate => ({
  name,
  path,
  image,
  imageAlt,
  sourceUrl: `https://github.com/${repository}/tree/main/${path}`,
  degitSource: `${repository}/${path}`,
});

export const buildPages: BuildPage[] = useCasesSchema
  .parse(useCasesJson)
  .useCases.flatMap((useCase) => {
    const pageSlug = (channelSlug: string) => `${useCase.slug}-${channelSlug}`;
    const titleFor = (label: string) => useCase.title.replaceAll("{channel}", label);

    return useCase.channels.map((channel): BuildPage => {
      const slug = pageSlug(channel.slug);
      const integration = requireChannelIntegration(channel.integration, slug);
      const fill = (text: string) => text.replaceAll("{channel}", channel.label);

      return {
        slug,
        title: titleFor(channel.label),
        description: fill(useCase.description),
        intro: fill(useCase.intro),
        useCase: { slug: useCase.slug, name: useCase.name },
        channel: { slug: channel.slug, label: channel.label, why: channel.why, integration },
        template: templateOf(useCase.template),
        demo: useCase.demo,
        highlights: useCase.highlights,
        steps: useCase.steps.map((step) => ({
          title: fill(step.title),
          markdown:
            "markdown" in step
              ? fill(step.markdown)
              : step.fromIntegration
                  .map((section) => integrationSection(integration, section, slug))
                  .join("\n\n"),
        })),
        customize: useCase.customize,
        alternatives: channel.alternatives.map((alternative) =>
          requireChannelIntegration(alternative, slug),
        ),
        siblings: useCase.channels
          .filter((sibling) => sibling.slug !== channel.slug)
          .map((sibling) => ({
            slug: pageSlug(sibling.slug),
            label: sibling.label,
            title: titleFor(sibling.label),
          })),
      };
    });
  });

const duplicateSlug = buildPages.find(
  (page, index) => buildPages.findIndex(({ slug }) => slug === page.slug) !== index,
);
if (duplicateSlug) {
  throw new Error(`Build page slug "${duplicateSlug.slug}" is declared more than once.`);
}

export const getBuildPage = (slug: string): BuildPage | undefined =>
  buildPages.find((page) => page.slug === slug);
