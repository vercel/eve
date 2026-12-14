export interface ChallengeWinnerLink {
  readonly label: string;
  readonly href: string;
}

export interface ChallengeWinner {
  readonly title: string;
  readonly author: string;
  readonly authorUrl: string;
  readonly description: string;
  readonly links: readonly ChallengeWinnerLink[];
}

export const challengeWinners: readonly ChallengeWinner[] = [
  {
    title: "Eve-Bot on a Charm",
    author: "@shaivpidadi",
    authorUrl: "https://x.com/shaivpidadi",
    description:
      'A voice-activated eve agent running on a Charm device. Hold the button to ask, hear it answer out loud, and let it work on its own computer—pausing for your tap before anything irreversible or writing up full meeting notes on "take notes."',
    links: [
      { label: "Live site", href: "https://eve-bot.dev/" },
      { label: "GitHub", href: "https://github.com/Shaivpidadi/eve-bot" },
      { label: "Post on X", href: "https://x.com/shaivpidadi/status/2131498106378170566" },
    ],
  },
  {
    title: "Diffcast",
    author: "@IsaacTheHarper",
    authorUrl: "https://x.com/IsaacTheHarper",
    description:
      "An overnight eve agent that turns the news and topics you follow into a daily two-host podcast. Listen in the morning, then call in with a question and the hosts answer live.",
    links: [
      { label: "Watch demo", href: "https://youtu.be/vORFqKngqj4" },
      { label: "Author on X", href: "https://x.com/IsaacTheHarper" },
    ],
  },
  {
    title: "Forging Spoons",
    author: "@rblalock",
    authorUrl: "https://x.com/rblalock",
    description:
      "Text what you want and it dynamically forges a custom eve agent for you in seconds.",
    links: [
      { label: "Watch demo", href: "https://youtu.be/ChCwkKa9s1k" },
      { label: "Author on X", href: "https://x.com/rblalock" },
    ],
  },
  {
    title: "8090 Agentic Interview Platform",
    author: "@melbourneandrew",
    authorUrl: "https://x.com/melbourneandrew",
    description:
      "A technical interview platform built on Vercel where an eve agent on Vercel Workflow acts as a design partner challenging a candidate's assumptions while their app builds live in a Vercel Sandbox wired to AI Gateway.",
    links: [
      {
        label: "Watch demo on X",
        href: "https://x.com/melbourneandrew/status/2131550115475358141",
      },
    ],
  },
  {
    title: "Instagram Reels Video Editor",
    author: "@romanf_cc",
    authorUrl: "https://x.com/romanf_cc",
    description: "An eve agent that edits, cuts, and assembles videos for Instagram Reels.",
    links: [
      { label: "Watch demo", href: "https://youtu.be/dzXPsBEnXw0" },
      { label: "Post on X", href: "https://x.com/romanf_cc/status/2130360166109630777" },
    ],
  },
  {
    title: "eve-tui",
    author: "@dylayed",
    authorUrl: "https://x.com/dylayed",
    description:
      "An eve extension that lets terminal agents render generative UIs directly in the terminal—weather, stock charts, a music player, and more—instead of walls of text.",
    links: [
      { label: "GitHub", href: "https://github.com/taeold/eve-tui" },
      { label: "Author on X", href: "https://x.com/dylayed" },
    ],
  },
  {
    title: "Vatson Office",
    author: "@zoltanfodor_",
    authorUrl: "https://x.com/zoltanfodor_",
    description:
      "An open-source eve extension, MCP server, and AI SDK toolset letting agents create Word, Excel, PowerPoint, and CSV files with live formulas and charts, then read them back as text.",
    links: [{ label: "Author on X", href: "https://x.com/zoltanfodor_" }],
  },
  {
    title: "Sales Research Agent",
    author: "@vishalanton_",
    authorUrl: "https://x.com/vishalanton_",
    description:
      "An eve agent that runs sales research with Stagehand and Browserbase and writes results straight into Notion so the team can review work without opening an agent dashboard.",
    links: [
      { label: "View demo", href: "https://t.co/jlixGI40Ka" },
      { label: "Author on X", href: "https://x.com/vishalanton_" },
    ],
  },
  {
    title: "belongs-to",
    author: "@MatSilverstein",
    authorUrl: "https://x.com/MatSilverstein",
    description:
      "A family document mapper running in your own Vercel project that maps who owns what, cites every page, repairs failed checks, and highlights gaps in red before drawing conclusions.",
    links: [{ label: "Author on X", href: "https://x.com/MatSilverstein" }],
  },
  {
    title: "BreachWatch",
    author: "@sn0wcrashh",
    authorUrl: "https://x.com/sn0wcrashh",
    description:
      "A weekly breach and infostealer monitoring agent delivering reports across Slack, WhatsApp, and a TUI.",
    links: [{ label: "Author on X", href: "https://x.com/sn0wcrashh" }],
  },
];
