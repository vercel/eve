import { readFile } from "node:fs/promises";
import { join } from "node:path";
import satori from "satori";
import { ChatMockup, type ChatPlatform, DEVICE } from "@/components/chat-mockups";
import { useCasePath } from "@/lib/geistdocs/canonical";
import { brandLogos } from "./brand-logos";
import type { BuildMockup, BuildPage } from "./data";
import { getBuildPage } from "./data";

/** Width of a messages-only mockup, in CSS px. Phones use the device width. */
const THREAD_WIDTH = 300;

const FONT_WEIGHTS = [400, 500, 600, 700] as const;

/**
 * Inter is bundled so a mockup draws the same glyphs in every browser: satori
 * turns its text into paths. SF Pro is the real iOS face, but its license does
 * not allow shipping it; Inter is the closest open match.
 */
const loadFonts = () =>
  Promise.all(
    FONT_WEIGHTS.map(async (weight) => ({
      name: "Inter",
      weight,
      style: "normal" as const,
      data: await readFile(
        join(process.cwd(), "lib/build/fonts", `inter-latin-${weight}-normal.woff`),
      ),
    })),
  );

export interface RenderedMockup {
  svg: string;
  width: number;
  height: number;
}

/** The mockup's public path; the proxy rewrites it to the locale route. */
export const mockupSrc = (page: BuildPage, file: string) =>
  `${useCasePath(page.slug)}/mockups/${file}`;

/** How the alt text names each app. */
const platformLabel: Record<ChatPlatform, string> = {
  imessage: "iMessage",
  telegram: "Telegram",
  email: "Email",
  "web-chat": "Web chat",
};

/** The conversation as text, for the image's alt. */
export const mockupAlt = ({ conversation, platform }: BuildMockup) =>
  [
    `${platformLabel[platform]} conversation with ${conversation.business}.`,
    ...conversation.lines.map((line) => {
      if ("divider" in line) return `${line.divider}.`;
      const who =
        line.from === "customer"
          ? conversation.customer.name
          : "author" in line && line.author
            ? line.author
            : conversation.business;
      return "text" in line
        ? `${who}: ${line.text}`
        : `${who} sent ${line.attachment === "photo" ? "a photo" : "a shipping label"}.`;
    }),
  ].join(" ");

/**
 * Draws one of a page's mockups as a static SVG with satori. Pages and the
 * mockup route both call this; it runs once per file at build time.
 */
export const renderMockup = async (slug: string, file: string): Promise<RenderedMockup | null> => {
  "use cache";
  const page = getBuildPage(slug);
  const mockup = page?.mockups.find((item) => item.file === file);
  if (!page || !mockup) {
    return null;
  }
  const svg = await satori(
    <ChatMockup
      conversation={mockup.conversation}
      logo={brandLogos[page.brand]}
      platform={mockup.platform}
      variant={mockup.variant}
    />,
    { width: mockup.variant === "device" ? DEVICE.width : THREAD_WIDTH, fonts: await loadFonts() },
  );
  const size = /^<svg width="([\d.]+)" height="([\d.]+)"/.exec(svg);
  if (!size) {
    throw new Error(`satori returned an SVG without a size for ${slug}/${file}.`);
  }
  return { svg, width: Number(size[1]), height: Number(size[2]) };
};
