import { z } from "zod";
import { getIntegration, type Integration } from "@/lib/integrations/data";
import useCasesJson from "./use-cases.json";

/**
 * Programmatic "Build X with eve" landing pages. `use-cases.json` declares each
 * use case once, with the channels it can run on; every use case × channel pair
 * becomes one page at `/build/<use-case>-<channel>`. Channel setup is read from
 * the integration gallery, so a page never drifts from the channel's own docs.
 *
 * Copy may use `{channel}` (the channel label) and `{channelInstructions}`
 * (the channel's extra instruction lines).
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
        capabilities: z.array(
          z.strictObject({
            title: z.string().min(1),
            body: z.string().min(1),
            href: z.string().startsWith("/"),
          }),
        ),
        steps: z.array(stepSchema).min(1),
        channels: z
          .array(
            z.strictObject({
              slug: slugSchema,
              label: z.string().min(1),
              integration: z.string().min(1),
              why: z.string().min(1),
              instructions: z.string(),
              alternatives: z.array(z.string().min(1)),
            }),
          )
          .min(1),
      }),
    )
    .min(1),
});

export interface BuildStep {
  title: string;
  markdown: string;
}

export interface BuildCapability {
  title: string;
  body: string;
  href: string;
}

export interface BuildPage {
  /** URL slug: `<use-case>-<channel>`. */
  slug: string;
  title: string;
  description: string;
  intro: string;
  useCase: { slug: string; name: string };
  channel: { slug: string; label: string; why: string; integration: Integration };
  capabilities: BuildCapability[];
  steps: BuildStep[];
  /** Other providers for the same channel, shown as related integrations. */
  alternatives: Integration[];
  /** The same use case on its other channels. */
  siblings: Array<{ slug: string; label: string; title: string }>;
}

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

export const buildPages: BuildPage[] = useCasesSchema
  .parse(useCasesJson)
  .useCases.flatMap((useCase) => {
    const pageSlug = (channelSlug: string) => `${useCase.slug}-${channelSlug}`;
    const titleFor = (label: string) => useCase.title.replaceAll("{channel}", label);

    return useCase.channels.map((channel): BuildPage => {
      const slug = pageSlug(channel.slug);
      const integration = requireChannelIntegration(channel.integration, slug);
      const fill = (text: string) =>
        text
          .replaceAll("{channelInstructions}", channel.instructions)
          .replaceAll("{channel}", channel.label);

      return {
        slug,
        title: titleFor(channel.label),
        description: fill(useCase.description),
        intro: fill(useCase.intro),
        useCase: { slug: useCase.slug, name: useCase.name },
        channel: { slug: channel.slug, label: channel.label, why: channel.why, integration },
        capabilities: useCase.capabilities,
        steps: useCase.steps.map((step) => ({
          title: fill(step.title),
          markdown:
            "markdown" in step
              ? fill(step.markdown)
              : step.fromIntegration
                  .map((section) => integrationSection(integration, section, slug))
                  .join("\n\n"),
        })),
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
