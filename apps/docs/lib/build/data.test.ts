import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getIntegration } from "@/lib/integrations/data";
import { buildPages, extractExcerpt, getBuildPage } from "./data";
import { brandLogos } from "./brand-logos";
import { templateImages } from "./template-images";

const repositoryRoot = path.join(import.meta.dirname, "../../../..");

describe("build pages", () => {
  it("generates one support agent page per channel and per combination", () => {
    expect(buildPages.map(({ slug, title }) => ({ slug, title }))).toEqual([
      {
        slug: "support-agent-imessage",
        title: "Build an AI support agent for iMessage and SMS with eve",
      },
      { slug: "support-agent-email", title: "Build an AI support agent for email with eve" },
      {
        slug: "support-agent-web-chat",
        title: "Build an AI support agent for web chat with eve",
      },
      {
        slug: "support-agent-telegram",
        title: "Build an AI support agent for Telegram with eve",
      },
      {
        slug: "support-agent-email-and-imessage",
        title: "Build an AI support agent for email and iMessage with eve",
      },
    ]);
  });

  it("sets up every channel of a combination and shows each one's UI", () => {
    const page = getBuildPage("support-agent-email-and-imessage");
    const resend = getIntegration("chat-sdk-resend");
    const linq = getIntegration("linq");

    expect(page?.channels.map(({ slug }) => slug)).toEqual(["email", "imessage"]);
    expect(page?.steps.map(({ title }) => title)).toEqual([
      "Set up the template",
      "Add the email channel",
      "Configure email",
      "Add the iMessage and SMS channel",
      "Configure iMessage and SMS",
      "Deploy",
    ]);
    expect(page?.steps[1]?.markdown).toBe(`${resend?.install}\n\n${resend?.quickStart}`);
    expect(page?.steps[4]?.markdown).toBe(linq?.configure);
    expect(page?.hero.map(({ mockup }) => mockup.platform)).toEqual(["email", "imessage", "email"]);
    expect(page?.alternatives.map(({ slug }) => slug)).toEqual([
      "chat-sdk-gmail",
      "photon",
      "chat-sdk-sendblue",
      "blooio",
    ]);
  });

  it("starts each page with the commands that copy the template and add its channels", () => {
    expect(getBuildPage("support-agent-email-and-imessage")?.quickstart).toBe(
      [
        "npx degit vercel/eve/apps/templates/eve-support-agent-template support-agent",
        "cd support-agent && pnpm install",
        "pnpm dlx eve add channel/chat-sdk-resend",
        "pnpm dlx eve add channel/linq",
        "pnpm dev",
      ].join("\n"),
    );
    expect(getBuildPage("support-agent-imessage")?.quickstart).toBe(
      [
        "npx degit vercel/eve/apps/templates/eve-support-agent-imessage-template support-agent",
        "cd support-agent && pnpm install",
        "pnpm dev",
      ].join("\n"),
    );
    expect(getBuildPage("support-agent-web-chat")?.quickstart).toBe(
      [
        "npx degit vercel/eve/apps/templates/eve-support-agent-web-template support-agent",
        "cd support-agent && pnpm install",
        "pnpm dev",
      ].join("\n"),
    );
  });

  it("wires one-click Deploy with Vercel URLs matching each variant template README", () => {
    for (const slug of ["support-agent-imessage", "support-agent-web-chat"]) {
      const page = getBuildPage(slug);
      expect(page?.deployUrl).toMatch(/^https:\/\/vercel\.com\/new\/clone\?/);
      const readme = readFileSync(
        path.join(repositoryRoot, page!.template.path, "README.md"),
        "utf8",
      );
      expect(readme).toContain(page!.deployUrl);
      expect(page?.steps.map(({ title }) => title)).not.toContainEqual(
        expect.stringMatching(/^Add the /),
      );
    }
  });

  it("fills every channel placeholder", () => {
    for (const page of buildPages) {
      const text = [page.title, page.description, page.intro, ...page.steps.map((s) => s.markdown)];
      expect(text.join("\n")).not.toContain("{channel}");
    }
  });

  it("reads channel setup from the integration gallery", () => {
    const page = getBuildPage("support-agent-telegram");
    const telegram = getIntegration("telegram");

    expect(page?.channel.integration).toBe(telegram);
    expect(page?.steps).toContainEqual({
      title: "Add the Telegram channel",
      markdown: `${telegram?.install}\n\n${telegram?.quickStart}`,
    });
    expect(page?.steps).toContainEqual({
      title: "Configure Telegram",
      markdown: telegram?.configure,
    });
  });

  it("points at a template that exists in the repository", () => {
    for (const page of buildPages) {
      const readme = readFileSync(
        path.join(repositoryRoot, page.template.path, "README.md"),
        "utf8",
      );
      expect(readme.length).toBeGreaterThan(0);
      expect(page.template.sourceUrl).toBe(
        `https://github.com/vercel/eve/tree/main/${page.template.path}`,
      );
    }
  });

  it("finds every highlight excerpt in the template source", () => {
    for (const page of buildPages) {
      for (const highlight of page.highlights) {
        const source = readFileSync(
          path.join(repositoryRoot, page.template.path, highlight.file),
          "utf8",
        );
        const excerpt = extractExcerpt(source, highlight.start, highlight.end);
        expect(excerpt.split("\n").length).toBeLessThanOrEqual(30);
        expect(excerpt).not.toMatch(/^\s/);
      }
    }
  });

  it("registers every screenshot a page shows", () => {
    for (const page of buildPages) {
      for (const key of page.demo.flatMap((step) => ("image" in step ? [step.image] : []))) {
        expect(templateImages, key).toHaveProperty([key]);
      }
    }
  });

  it("gives every step a unique title, which the page uses as its key", () => {
    for (const page of buildPages) {
      const titles = page.steps.map(({ title }) => title);
      expect(new Set(titles).size).toBe(titles.length);
    }
  });

  it("links each page to its siblings and alternative providers", () => {
    const page = getBuildPage("support-agent-imessage");

    expect(page?.siblings.map(({ slug }) => slug)).toEqual([
      "support-agent-email",
      "support-agent-web-chat",
      "support-agent-telegram",
      "support-agent-email-and-imessage",
    ]);
    expect(page?.alternatives.map(({ slug }) => slug)).toEqual([
      "photon",
      "chat-sdk-sendblue",
      "blooio",
    ]);
  });

  it("registers every brand logo a page shows", () => {
    for (const page of buildPages) {
      expect(brandLogos, page.brand).toHaveProperty([page.brand]);
    }
  });

  it("draws each page's conversations in its channel's UI", () => {
    expect(buildPages.map(({ channel }) => channel.platform)).toEqual([
      "imessage",
      "email",
      "web-chat",
      "telegram",
      "email",
    ]);
    for (const page of buildPages) {
      expect(page.hero).toHaveLength(3);
      expect(page.demo.filter((step) => "mockup" in step)).toHaveLength(2);
    }
  });

  it("lists each page's mockups once, as phones for the hero and threads for the demo", () => {
    for (const page of buildPages) {
      const files = page.mockups.map(({ file }) => file);
      expect(new Set(files).size).toBe(files.length);
      expect(page.hero.map(({ mockup }) => mockup.variant)).toEqual(["device", "device", "device"]);
      expect(files).toEqual(
        expect.arrayContaining([
          ...page.hero.map(({ mockup }) => mockup.file),
          ...page.demo.flatMap((step) => ("mockup" in step ? [step.mockup.file] : [])),
        ]),
      );
      expect(files.every((file) => /^[a-z0-9-]+$/.test(file))).toBe(true);
    }
  });

  it("returns undefined for unknown slugs", () => {
    expect(getBuildPage("support-agent-fax")).toBeUndefined();
  });
});

describe("extractExcerpt", () => {
  const source = ["const a = 1;", "  export const b = {", "    c: 1,", "  };", "const d = 2;"].join(
    "\n",
  );

  it("returns the dedented lines between the anchors", () => {
    expect(extractExcerpt(source, "export const b", "};")).toBe("export const b = {\n  c: 1,\n};");
  });

  it("fails loudly when an anchor is missing", () => {
    expect(() => extractExcerpt(source, "export const z", "};")).toThrow(/start not found/);
    expect(() => extractExcerpt(source, "export const b", "});")).toThrow(/end not found/);
  });
});
