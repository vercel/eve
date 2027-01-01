import { z } from "zod";
import { type ChatConversation, type ChatPlatform, chatPlatforms } from "@/components/chat-mockups";
import { getIntegration, type Integration } from "@/lib/integrations/data";
import useCasesJson from "./use-cases.json";

/**
 * Programmatic "Build X with eve" landing pages. `use-cases.json` declares each
 * use case once, with the template it showcases and the channels it can run on;
 * every use case × channel pair becomes one page at `/use-cases/<use-case>-<channel>`,
 * and each declared combination of channels becomes one page at
 * `/use-cases/<use-case>-<channel>-and-<channel>`.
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

const conversationSchema = z.strictObject({
  business: z.string().min(1),
  customer: z.strictObject({ name: z.string().min(1), email: z.string().optional() }),
  subject: z.string().optional(),
  lines: z
    .array(
      z.union([
        z.strictObject({
          from: z.enum(["customer", "agent"]),
          text: z.string().min(1),
          author: z.string().optional(),
        }),
        z.strictObject({
          from: z.enum(["customer", "agent"]),
          attachment: z.enum(["photo", "label"]),
        }),
        z.strictObject({ divider: z.string().min(1) }),
      ]),
    )
    .min(1),
}) satisfies z.ZodType<ChatConversation>;

const templateSchema = z.strictObject({
  name: z.string().min(1),
  path: z.string().regex(/^apps\/templates\/[a-z0-9-]+$/),
});

const deployUrlSchema = z.string().url().startsWith("https://vercel.com/new/clone?");

const useCasesSchema = z.strictObject({
  useCases: z
    .array(
      z.strictObject({
        slug: slugSchema,
        name: z.string().min(1),
        title: z.string().includes("{channel}"),
        description: z.string().min(1),
        intro: z.string().min(1),
        template: templateSchema,
        brand: slugSchema,
        conversations: z.record(z.string(), conversationSchema),
        hero: z
          .array(z.strictObject({ conversation: z.string().min(1), caption: z.string().min(1) }))
          .min(1),
        demo: z.array(
          z.union([
            z.strictObject({
              title: z.string().min(1),
              body: z.string().min(1),
              conversation: z.string().min(1),
            }),
            z.strictObject({
              title: z.string().min(1),
              body: z.string().min(1),
              image: z.string().min(1),
              imageAlt: z.string().min(1),
            }),
          ]),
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
              platform: z.enum(chatPlatforms as [string, ...string[]]),
              why: z.string().min(1),
              alternatives: z.array(z.string().min(1)),
              template: templateSchema.optional(),
              deployUrl: deployUrlSchema.optional(),
            }),
          )
          .min(1),
        /** Multi-channel pages: the same agent on several channels at once. */
        combinations: z
          .array(
            z.strictObject({
              channels: z.array(slugSchema).min(2),
              label: z.string().min(1),
              why: z.string().min(1),
            }),
          )
          .default([]),
      }),
    )
    .min(1),
});

type UseCaseData = z.infer<typeof useCasesSchema>["useCases"][number];

/**
 * One conversation drawn in the page's channel UI, prerendered to a static SVG
 * at `/use-cases/<slug>/mockups/<file>` by `lib/build/mockups.tsx`. The path has
 * no extension so the docs proxy rewrites it to the locale route like a page.
 */
export interface BuildMockup {
  /** `<platform>-<conversation>` for a phone, with `-thread` for messages only. */
  file: string;
  conversation: ChatConversation;
  platform: ChatPlatform;
  variant: "device" | "thread";
}

/** One channel a page sets up. */
export interface BuildChannel {
  slug: string;
  label: string;
  why: string;
  platform: ChatPlatform;
  integration: Integration;
  /** The registry item `eve add` installs, such as `channel/linq`. */
  registryItem: string;
}

export type BuildDemoStep =
  | { title: string; body: string; mockup: BuildMockup }
  | { title: string; body: string; image: string; imageAlt: string };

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
  sourceUrl: string;
  cloneUrl: string;
}

export interface BuildPage {
  /** URL slug: `<use-case>-<channel>`. */
  slug: string;
  title: string;
  description: string;
  intro: string;
  useCase: { slug: string; name: string };
  /**
   * What the page is about: one channel, or a combination named by its label
   * (such as "email and iMessage"). `platform` and `integration` are the first
   * channel's, for the page's lead logo and Open Graph image.
   */
  channel: {
    slug: string;
    label: string;
    why: string;
    platform: ChatPlatform;
    integration: Integration;
  };
  /** Every channel the page sets up, in order: one, or each in a combination. */
  channels: BuildChannel[];
  /** The few commands that copy the template and add the page's channels. */
  quickstart: string;
  template: BuildTemplate;
  /** One-click Vercel deploy URL when this page has a pre-wired channel template variant. */
  deployUrl?: string;
  /** Key of the demo business's logo in `lib/build/brand-logos.ts`. */
  brand: string;
  hero: Array<{ caption: string; mockup: BuildMockup }>;
  demo: BuildDemoStep[];
  highlights: BuildHighlight[];
  steps: BuildStep[];
  customize: string[];
  /** Other providers of the same channels (iMessage through Photon instead of Linq), never other channels. */
  alternatives: Integration[];
  /** The same use case on its other channels and combinations. */
  siblings: Array<{ slug: string; label: string; title: string }>;
  /** Every mockup the page shows, one entry per file. */
  mockups: BuildMockup[];
}

const repository = "vercel/eve";

const requireChannelIntegration = (slug: string, page: string): Integration => {
  const integration = getIntegration(slug);
  if (integration?.type !== "channel") {
    throw new Error(`Build page "${page}" references unknown channel integration "${slug}".`);
  }
  return integration;
};

/** The registry item an integration's install instructions add, such as `channel/linq`. */
const registryItemOf = (integration: Integration, page: string): string => {
  const item = integration.install?.match(/\beve add (channel\/[a-z0-9-]+)/)?.[1];
  if (!item) {
    throw new Error(
      `Build page "${page}" needs an \`eve add channel/...\` command in integration "${integration.slug}".`,
    );
  }
  return item;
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

const localConnectProvisioning = (
  deployUrl: string | undefined,
  registryItem: string,
): string | undefined => {
  if (!deployUrl) return undefined;
  const raw = new URL(deployUrl).searchParams.get("connect");
  if (!raw) return undefined;
  const connectors = JSON.parse(raw) as Array<{
    type?: string;
    env?: string;
    triggerPath?: string;
  }>;
  const first = connectors[0];
  if (!first?.type || !first.env) return undefined;
  const triggerFlags = first.triggerPath ? ` --triggers --trigger-path ${first.triggerPath}` : "";
  return [
    `When setting up locally instead of clicking **Deploy with Vercel**, provision the connector and store its UID in \`${first.env}\` (or run \`pnpm dlx eve add ${registryItem}\` for guided setup):`,
    "",
    "```bash",
    `vercel connect create ${first.type}${triggerFlags}`,
    "```",
  ].join("\n");
};

const extraDeployEnvVars = (deployUrl: string | undefined, markdown: string): string[] => {
  if (!deployUrl) return [];
  const env = new URL(deployUrl).searchParams.get("env");
  if (!env) return [];
  return env
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && !markdown.includes(`\`${name}\``));
};

const templateOf = ({ name, path }: UseCaseData["template"]): BuildTemplate => ({
  name,
  path,
  sourceUrl: `https://github.com/${repository}/tree/main/${path}`,
  cloneUrl: `https://github.com/${repository}.git`,
});

export const buildPages: BuildPage[] = useCasesSchema
  .parse(useCasesJson)
  .useCases.flatMap((useCase) => {
    const titleFor = (label: string) => useCase.title.replaceAll("{channel}", label);
    const baseTemplate = templateOf(useCase.template);

    /** Each page: one channel, or a combination of several. */
    const targets = [
      ...useCase.channels.map((channel) => ({
        slug: `${useCase.slug}-${channel.slug}`,
        label: channel.label,
        why: channel.why,
        channels: [channel.slug],
        template: channel.template ? templateOf(channel.template) : baseTemplate,
        hasChannelVariant: channel.template !== undefined,
        deployUrl: channel.deployUrl,
      })),
      ...useCase.combinations.map((combination) => ({
        slug: `${useCase.slug}-${combination.channels.join("-and-")}`,
        label: combination.label,
        why: combination.why,
        channels: combination.channels,
        template: baseTemplate,
        hasChannelVariant: false,
        deployUrl: undefined,
      })),
    ];

    return targets.map((target): BuildPage => {
      const { slug, template, hasChannelVariant, deployUrl } = target;
      const channels = target.channels.map((channelSlug): BuildChannel => {
        const channel = useCase.channels.find((candidate) => candidate.slug === channelSlug);
        if (!channel) {
          throw new Error(`Build page "${slug}" references unknown channel "${channelSlug}".`);
        }
        const integration = requireChannelIntegration(channel.integration, slug);
        return {
          slug: channel.slug,
          label: channel.label,
          why: channel.why,
          platform: channel.platform as ChatPlatform,
          integration,
          registryItem: registryItemOf(integration, slug),
        };
      });
      const [primary] = channels as [BuildChannel, ...BuildChannel[]];
      const fill = (text: string, label = target.label) =>
        text.replaceAll("{channel}", label).replaceAll("{template}", template.path);
      const conversation = (id: string): ChatConversation => {
        const found = useCase.conversations[id];
        if (!found)
          throw new Error(`Build page "${slug}" references unknown conversation "${id}".`);
        return found;
      };
      // A combination takes turns between its channels, so the page shows each UI.
      const channelAt = (index: number) => channels[index % channels.length] ?? primary;
      const mockup = (
        id: string,
        variant: BuildMockup["variant"],
        platform: ChatPlatform,
      ): BuildMockup => ({
        file: variant === "device" ? `${platform}-${id}` : `${platform}-${id}-thread`,
        conversation: conversation(id),
        platform,
        variant,
      });
      const hero = useCase.hero.map((item, index) => ({
        caption: item.caption,
        mockup: mockup(item.conversation, "device", channelAt(index).platform),
      }));
      let demoIndex = 0;
      const demo = useCase.demo.map((step): BuildDemoStep => {
        if (!("conversation" in step)) return step;
        const platform = channelAt(demoIndex++).platform;
        return {
          title: step.title,
          body: step.body,
          mockup: mockup(step.conversation, "thread", platform),
        };
      });

      // Setup steps read from the integration gallery repeat for each channel:
      // a run of them is emitted once, at its first step, channel by channel.
      type SetupStep = Extract<UseCaseData["steps"][number], { fromIntegration: unknown }>;
      const isSetup = (step: UseCaseData["steps"][number] | undefined): step is SetupStep =>
        step !== undefined && "fromIntegration" in step;
      const steps = useCase.steps.flatMap((step, index, all): BuildStep[] => {
        if (!isSetup(step)) {
          const title = fill(step.title);
          let markdown = fill(step.markdown);
          if (title === "Deploy") {
            const extra = extraDeployEnvVars(deployUrl, markdown);
            if (extra.length > 0) {
              const list = extra.map((name) => `\`${name}\``).join(", ");
              markdown = `${markdown}\n\nAlso set ${list} in your project's environment variables so the deployed app is protected in production.`;
            }
          }
          return [{ title, markdown }];
        }
        if (isSetup(all[index - 1])) {
          return [];
        }
        const run: SetupStep[] = [];
        for (let next = index; isSetup(all[next]); next += 1) {
          run.push(all[next] as SetupStep);
        }
        return channels.flatMap((channel) =>
          run
            .filter(
              (setup) =>
                !hasChannelVariant ||
                !setup.fromIntegration.every(
                  (section) => section === "install" || section === "quickStart",
                ),
            )
            .map((setup) => {
              const sections = setup.fromIntegration.map((section) =>
                integrationSection(channel.integration, section, slug),
              );
              const provisioning =
                hasChannelVariant && setup.fromIntegration.includes("configure")
                  ? localConnectProvisioning(deployUrl, channel.registryItem)
                  : undefined;
              if (provisioning) sections.unshift(provisioning);
              return {
                title: fill(setup.title, channel.label),
                markdown: sections.join("\n\n"),
              };
            }),
        );
      });

      return {
        slug,
        title: titleFor(target.label),
        description: fill(useCase.description),
        intro: fill(useCase.intro),
        useCase: { slug: useCase.slug, name: useCase.name },
        channel: {
          slug: target.channels.join("-and-"),
          label: target.label,
          why: target.why,
          platform: primary.platform,
          integration: primary.integration,
        },
        channels,
        quickstart: [
          `git clone --depth 1 ${template.cloneUrl}`,
          `cd eve/${template.path} && pnpm install`,
          ...(hasChannelVariant
            ? []
            : channels.map((channel) => `pnpm dlx eve add ${channel.registryItem}`)),
          "pnpm dev",
        ].join("\n"),
        template,
        ...(deployUrl ? { deployUrl } : {}),
        brand: useCase.brand,
        hero,
        demo,
        highlights: useCase.highlights,
        steps,
        customize: useCase.customize,
        alternatives: channels
          .flatMap((channel) => {
            const declared = useCase.channels.find(({ slug: s }) => s === channel.slug);
            return (declared?.alternatives ?? []).map((alternative) =>
              requireChannelIntegration(alternative, slug),
            );
          })
          .filter((item, index, all) => all.findIndex(({ slug: s }) => s === item.slug) === index),
        siblings: targets
          .filter((sibling) => sibling.slug !== slug)
          .map((sibling) => ({
            slug: sibling.slug,
            label: sibling.label,
            title: titleFor(sibling.label),
          })),
        mockups: [
          ...hero.map((item) => item.mockup),
          ...demo.flatMap((step) => ("mockup" in step ? [step.mockup] : [])),
        ].filter((item, index, all) => all.findIndex(({ file }) => file === item.file) === index),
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
