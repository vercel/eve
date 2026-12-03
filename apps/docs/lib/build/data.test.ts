import { describe, expect, it } from "vitest";
import { getIntegration } from "@/lib/integrations/data";
import { buildPages, getBuildPage } from "./data";

describe("build pages", () => {
  it("generates one support agent page per channel", () => {
    expect(buildPages.map(({ slug, title }) => ({ slug, title }))).toEqual([
      {
        slug: "support-agent-imessage",
        title: "Build a support agent for iMessage and SMS with eve",
      },
      { slug: "support-agent-email", title: "Build a support agent for email with eve" },
      { slug: "support-agent-web-chat", title: "Build a support agent for web chat with eve" },
      { slug: "support-agent-telegram", title: "Build a support agent for Telegram with eve" },
    ]);
  });

  it("fills every channel placeholder", () => {
    for (const page of buildPages) {
      const text = [page.title, page.description, page.intro, ...page.steps.map((s) => s.markdown)];
      expect(text.join("\n")).not.toMatch(/\{channel(?:Instructions)?\}/);
    }
  });

  it("reads channel setup from the integration gallery", () => {
    const page = getBuildPage("support-agent-telegram");
    const telegram = getIntegration("telegram");

    expect(page?.channel.integration).toBe(telegram);
    expect(page?.steps.map(({ title }) => title)).toContain("Add the Telegram channel");
    expect(page?.steps).toContainEqual({
      title: "Configure Telegram",
      markdown: telegram?.configure,
    });
    expect(page?.steps).toContainEqual({
      title: "Add the Telegram channel",
      markdown: `${telegram?.install}\n\n${telegram?.quickStart}`,
    });
  });

  it("tailors the shared instructions to each channel", () => {
    const playbook = (slug: string) =>
      getBuildPage(slug)?.steps.find(({ title }) => title === "Write the support playbook")
        ?.markdown;

    expect(playbook("support-agent-imessage")).toContain("Replies arrive as text messages.");
    expect(playbook("support-agent-email")).toContain("Replies are emails.");
  });

  it("links each page to its siblings and alternative providers", () => {
    const page = getBuildPage("support-agent-imessage");

    expect(page?.siblings.map(({ slug }) => slug)).toEqual([
      "support-agent-email",
      "support-agent-web-chat",
      "support-agent-telegram",
    ]);
    expect(page?.alternatives.map(({ slug }) => slug)).toEqual([
      "photon",
      "chat-sdk-sendblue",
      "twilio",
    ]);
  });

  it("gives every step a unique title, which the page uses as its key", () => {
    for (const page of buildPages) {
      const titles = page.steps.map(({ title }) => title);
      expect(new Set(titles).size).toBe(titles.length);
    }
  });

  it("returns undefined for unknown slugs", () => {
    expect(getBuildPage("support-agent-fax")).toBeUndefined();
  });
});
