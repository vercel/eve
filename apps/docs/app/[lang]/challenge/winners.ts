import type { WinnerArtworkId } from "./winner-artwork";

export interface ChallengeWinner {
  readonly id: WinnerArtworkId;
  readonly title: string;
  readonly author: string;
  readonly authorUrl: string;
  readonly avatar?: string;
  readonly description: string;
  readonly youtubeUrl?: string;
  readonly githubUrl?: string;
  readonly xPostUrl?: string;
}

export const challengeWinners: readonly ChallengeWinner[] = [
  {
    id: "eve-bot",
    title: "eve-bot on a Charm",
    author: "@shaivpidadi",
    authorUrl: "https://x.com/shaivpidadi",
    avatar: "/challenge/avatars/shaivpidadi.jpg",
    description:
      'A voice-activated eve agent running on a Charm device. Hold the button to ask, hear it answer out loud, and let it work on its own computer—pausing for your tap before anything irreversible or writing up full meeting notes on "take notes."',
    githubUrl: "https://github.com/Shaivpidadi/eve-bot",
    xPostUrl: "https://x.com/shaivpidadi/status/2131498106378170566",
  },
  {
    id: "diffcast",
    title: "Diffcast",
    author: "@IsaacTheHarper",
    authorUrl: "https://x.com/IsaacTheHarper",
    avatar: "/challenge/avatars/isaactheharper.jpg",
    description:
      "An overnight eve agent that turns the news and topics you follow into a daily two-host podcast. Listen in the morning, then call in with a question and the hosts answer live.",
    youtubeUrl: "https://youtu.be/vORFqKngqj4",
  },
  {
    id: "forging-spoons",
    title: "Forging Spoons",
    author: "@rblalock",
    authorUrl: "https://x.com/rblalock",
    avatar: "/challenge/avatars/rblalock.jpg",
    description:
      "Text what you want and it dynamically forges a custom eve agent for you in seconds.",
    youtubeUrl: "https://youtu.be/ChCwkKa9s1k",
  },
  {
    id: "8090-interview",
    title: "8090 Agentic Interview Platform",
    author: "@melbourneandrew",
    authorUrl: "https://x.com/melbourneandrew",
    avatar: "/challenge/avatars/melbourneandrew.jpg",
    description:
      "A technical interview platform built on Vercel where an eve agent on Vercel Workflow acts as a design partner challenging a candidate's assumptions while their app builds live in a Vercel Sandbox wired to AI Gateway.",
    xPostUrl: "https://x.com/melbourneandrew/status/2131550115475358141",
  },
  {
    id: "reels-editor",
    title: "Instagram Reels Video Editor",
    author: "@romanf_cc",
    authorUrl: "https://x.com/romanf_cc",
    avatar: "/challenge/avatars/romanf_cc.jpg",
    description: "An eve agent that edits, cuts, and assembles videos for Instagram Reels.",
    youtubeUrl: "https://youtu.be/dzXPsBEnXw0",
    xPostUrl: "https://x.com/romanf_cc/status/2130360166109630777",
  },
  {
    id: "eve-tui",
    title: "eve-tui",
    author: "@dylayed",
    authorUrl: "https://x.com/dylayed",
    avatar: "/challenge/avatars/dylayed.jpg",
    description:
      "An eve extension that lets terminal agents render generative UIs directly in the terminal—weather, stock charts, a music player, and more—instead of walls of text.",
    githubUrl: "https://github.com/taeold/eve-tui",
  },
  {
    id: "vatson-office",
    title: "Vatson Office",
    author: "@zoltanfodor_",
    authorUrl: "https://x.com/zoltanfodor_",
    description:
      "An open-source eve extension, MCP server, and AI SDK toolset letting agents create Word, Excel, PowerPoint, and CSV files with live formulas and charts, then read them back as text.",
  },
  {
    id: "sales-research",
    title: "Sales Research Agent",
    author: "@vishalanton_",
    authorUrl: "https://x.com/vishalanton_",
    avatar: "/challenge/avatars/vishalanton_.jpg",
    description:
      "An eve agent that runs sales research with Stagehand and Browserbase and writes results straight into Notion so the team can review work without opening an agent dashboard.",
    xPostUrl: "https://x.com/vishalanton_/status/2128576058274537926",
  },
  {
    id: "belongs-to",
    title: "belongs-to",
    author: "@MatSilverstein",
    authorUrl: "https://x.com/MatSilverstein",
    avatar: "/challenge/avatars/matsilverstein.jpg",
    description:
      "A family document mapper running in your own Vercel project that maps who owns what, cites every page, repairs failed checks, and highlights gaps in red before drawing conclusions.",
  },
  {
    id: "breachwatch",
    title: "BreachWatch",
    author: "@sn0wcrashh",
    authorUrl: "https://x.com/sn0wcrashh",
    avatar: "/challenge/avatars/sn0wcrashh.jpg",
    description:
      "A weekly breach and infostealer monitoring agent delivering reports across Slack, WhatsApp, and a TUI.",
  },
];
