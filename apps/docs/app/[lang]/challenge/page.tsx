import { SiGithub, SiX, SiYoutube } from "@icons-pack/react-simple-icons";
import { ArrowRight, ArrowUpRight, Plus } from "lucide-react";
import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { canonicalAlternates, canonicalRoutes } from "@/lib/geistdocs/canonical";
import { pageTitleMetadata } from "@/lib/geistdocs/metadata-title";
import { challengeStructuredData } from "@/lib/geistdocs/structured-data";
import { templateGalleryUrl } from "@/lib/templates/links";
import styles from "./challenge.module.css";
import {
  challengeDeadline,
  challengeHeadline,
  challengeTitle,
  eveOnX,
  winnerCount,
} from "./challenge-details";
import { GlyphField } from "./glyph-field";
import { HarnessLoop } from "./harness-loop-view";
import { WinnerArtwork } from "./winner-artwork";
import { challengeWinners } from "./winners";

const credits = "$100 in Vercel AI Gateway credits";
const swag = "limited-edition eve swag";
const prizes = `${credits} and ${swag}`;
const closingMessage =
  "Meet the 10 winning projects built with eve. Thank you to everyone who submitted.";
const description = `Meet the ${winnerCount} winners of the ${challengeTitle}.`;
const title = pageTitleMetadata(challengeTitle);

export const metadata: Metadata = {
  ...title,
  description,
  alternates: canonicalAlternates(canonicalRoutes.challenge),
  openGraph: { ...title.openGraph, description, url: canonicalRoutes.challenge },
  twitter: { ...title.twitter, description, card: "summary_large_image" },
};

const briefValue = "text-pretty text-heading-16 text-gray-1000 sm:text-heading-20";
const brief = [
  [
    "Prizes",
    <>
      <span className={briefValue}>{credits}</span>
      <span className="block pt-1 text-copy-14 text-gray-900">Plus {swag}</span>
    </>,
  ],
  ["Winners", <span className={briefValue}>{winnerCount}</span>],
  [
    "Judging",
    <ul className="space-y-1 text-copy-14 text-gray-900 sm:text-copy-16" role="list">
      <li>Technical complexity</li>
      <li>Usefulness</li>
      <li>Creativity</li>
    </ul>,
  ],
  [
    "Status",
    <>
      <span className={briefValue}>Winners announced</span>
      <span className="block pt-1 text-copy-14 text-gray-900">Closed {challengeDeadline}</span>
    </>,
  ],
] as const;

const templates = [
  {
    title: "Voice Agent",
    description: "Talk to your agent in the browser and follow along with a live transcript.",
    slug: "eve-voice-template",
    image:
      "https://images.ctfassets.net/e5382hct74si/2ooTuMfoAv4ufxRV9i6eL2/b9c363aa8d99f07d4ffd4972b6a61814/eve-voice-agent-3x.png",
  },
  {
    title: "eve Web Chat",
    description:
      "Give your agent a browser chat interface with streaming replies and tool activity.",
    slug: "eve-chat-template",
    image:
      "https://images.ctfassets.net/e5382hct74si/2nvBUG8fflDbjQEc6ZsFS/e0545d7ee60b274a92e4392b4017c06d/eve-chat-template-3x.png",
  },
  {
    title: "eve Coding Agent",
    description:
      "Ask your agent from Slack or GitHub to investigate an issue, review a change, or open a pull request.",
    slug: "eve-coding-agent-template",
    image:
      "https://images.ctfassets.net/e5382hct74si/17McJixTRhRSTxuY608S7W/a999a2326b936e67fdd9e41c81879aa5/eve-coding-agent-3x.png",
  },
] as const;

const faqs = [
  [
    "How were winners chosen?",
    "The eve team reviewed entries for technical complexity, usefulness, and creativity.",
  ],
  [
    "How will winners hear from the eve team?",
    "The eve team will follow up with winners on X with details.",
  ],
  ["What do winners receive?", `Each winner will receive ${prizes}.`],
  [
    "Where can I get help?",
    <>
      The eve team is happy to help. Tag{" "}
      <a className="font-medium text-gray-1000 underline underline-offset-4" href={eveOnX}>
        @eve on X
      </a>
      , or start a discussion in the{" "}
      <a
        className="font-medium text-gray-1000 underline underline-offset-4"
        href="https://github.com/vercel/eve/discussions"
      >
        vercel/eve GitHub repository
      </a>
      .
    </>,
  ],
] as const;

const container = "mx-auto w-full min-w-0 max-w-[80rem] px-4 sm:px-8";
const heading = "text-balance text-heading-32 text-gray-1000 sm:text-heading-40";
const primaryAction =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-gray-1000 px-4 text-label-14 font-medium text-background-100 hover:bg-gray-900";
const secondaryAction =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-gray-400 bg-background-100 px-4 text-label-14 font-medium text-gray-1000 hover:bg-gray-100";
const winnerIconLink =
  "inline-flex size-7 items-center justify-center rounded-md text-gray-900 transition-colors hover:bg-gray-200/70 hover:text-gray-1000";

const challengeFaqEntries = [
  {
    question: "How were winners chosen?",
    answer: "The eve team reviewed entries for technical complexity, usefulness, and creativity.",
  },
  {
    question: "How will winners hear from the eve team?",
    answer: "The eve team will follow up with winners on X with details.",
  },
  {
    question: "What do winners receive?",
    answer: `Each winner will receive ${prizes}.`,
  },
  {
    question: "Where can I get help?",
    answer:
      "The eve team is happy to help. Tag @eve on X, or start a discussion in the vercel/eve GitHub repository.",
  },
] as const;

export default function ChallengePage() {
  return (
    <main className="w-full min-w-0 pb-24">
      <JsonLd
        data={challengeStructuredData({
          faqs: challengeFaqEntries,
          title: challengeTitle,
        })}
      />
      <section aria-labelledby="challenge-title" className={styles.hero}>
        <GlyphField
          brightness={0.1}
          className={styles.backdrop}
          clearing={{ x: 0.2, y: 0.24, radiusX: 0.34, radiusY: 0.3 }}
          columns={96}
          density={0.16}
          fit="meet"
          rows={90}
          seed={7}
        />
        <div
          className={`${container} relative grid items-center pt-6 pb-10 sm:pt-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:gap-16 lg:pt-28 lg:pb-20`}
        >
          <div className="mx-auto w-full min-w-0 max-w-[36rem] lg:col-start-2 lg:row-start-1 lg:max-w-none">
            <HarnessLoop />
          </div>
          <div className="relative -mt-8 min-w-0 sm:-mt-12 lg:col-start-1 lg:row-start-1 lg:mt-0">
            <p className="inline-flex items-center rounded-full border border-gray-400 bg-background-100 px-3 py-1 text-label-13 font-medium text-gray-900">
              Winners announced
            </p>
            <h1
              className="mt-4 max-w-[11ch] text-balance text-heading-48 text-gray-1000 sm:text-heading-56 xl:text-heading-64"
              id="challenge-title"
            >
              <span className="sr-only">eve </span>
              {challengeHeadline}
            </h1>
            <p className="mt-5 max-w-[36rem] text-pretty text-copy-18 text-gray-900">
              {closingMessage}
            </p>
            <div className="mt-6 flex flex-col gap-3 sm:flex-row">
              <a className={primaryAction} href="#winners">
                View winners <ArrowRight aria-hidden size={16} />
              </a>
              <Link className={secondaryAction} href="/docs/getting-started" prefetch={true}>
                Get started with eve <ArrowRight aria-hidden size={16} />
              </Link>
            </div>
          </div>
        </div>
        <div className="relative bg-background-200">
          <dl
            className={`${container} grid divide-y divide-gray-400 border-t border-gray-400 sm:grid-cols-2 sm:gap-x-8 sm:divide-y-0 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,0.5fr)_minmax(0,1fr)_minmax(0,0.9fr)]`}
          >
            {brief.map(([term, value]) => (
              <div
                className="grid min-w-0 grid-cols-[5rem_minmax(0,1fr)] items-baseline gap-x-3 py-4 sm:block sm:py-5 lg:py-7"
                key={term}
              >
                <dt className="text-heading-16 text-gray-1000">{term}</dt>
                <dd className="min-w-0 sm:mt-2">{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section aria-labelledby="winners" className="border-b border-gray-400">
        <div className={`${container} py-16 sm:py-24`}>
          <h2 className={heading} id="winners">
            Winners
          </h2>
          <p className="mt-3 max-w-[42rem] text-pretty text-copy-16 text-gray-900">
            Ten projects selected for technical complexity, usefulness, and creativity.
          </p>
          <div className="mt-8 grid gap-4 md:grid-cols-2">
            {challengeWinners.map((winner) => {
              const xHref = winner.xPostUrl ?? winner.authorUrl;
              const xLabel = winner.xPostUrl
                ? `Post on X for ${winner.title}`
                : `${winner.author} on X`;
              return (
                <article
                  className="group flex min-w-0 flex-col overflow-hidden rounded-xl border border-gray-400 bg-background-100 transition-colors hover:border-gray-500"
                  key={winner.title}
                >
                  <WinnerArtwork id={winner.id} />
                  <div className="flex-1 p-5 lg:p-6">
                    <h3 className="text-heading-20 text-gray-1000">{winner.title}</h3>
                    <p className="mt-2 text-pretty text-copy-14 text-gray-900">
                      {winner.description}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-3 border-t border-gray-400/60 bg-background-200/40 px-5 py-3 lg:px-6">
                    <a
                      className="inline-flex min-w-0 items-center gap-2.5 text-label-14 font-medium text-gray-900 underline-offset-4 hover:text-gray-1000 hover:underline"
                      href={winner.authorUrl}
                      rel="noopener noreferrer"
                      target="_blank"
                    >
                      {winner.avatar ? (
                        <Image
                          alt=""
                          className="size-8 shrink-0 rounded-full border border-gray-400/60 object-cover"
                          height={32}
                          src={winner.avatar}
                          width={32}
                        />
                      ) : (
                        <span
                          aria-hidden
                          className="inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-gray-400/60 bg-gray-200 text-label-13 font-medium text-gray-900 uppercase"
                        >
                          {winner.author.replace(/^@/, "").slice(0, 1)}
                        </span>
                      )}
                      <span className="truncate">{winner.author}</span>
                    </a>
                    <div className="-mr-1.5 flex shrink-0 items-center gap-0.5">
                      {winner.youtubeUrl ? (
                        <a
                          aria-label={`Watch YouTube demo for ${winner.title}`}
                          className={winnerIconLink}
                          href={winner.youtubeUrl}
                          rel="noopener noreferrer"
                          target="_blank"
                        >
                          <SiYoutube aria-hidden className="size-[18px]" />
                        </a>
                      ) : null}
                      {winner.githubUrl ? (
                        <a
                          aria-label={`GitHub repository for ${winner.title}`}
                          className={winnerIconLink}
                          href={winner.githubUrl}
                          rel="noopener noreferrer"
                          target="_blank"
                        >
                          <SiGithub aria-hidden className="size-4" />
                        </a>
                      ) : null}
                      <a
                        aria-label={xLabel}
                        className={winnerIconLink}
                        href={xHref}
                        rel="noopener noreferrer"
                        target="_blank"
                      >
                        <SiX aria-hidden className="size-3.5" />
                      </a>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      </section>

      <section aria-labelledby="inspiration" className={`${container} py-16 sm:py-24`}>
        <h2 className={heading} id="inspiration">
          Looking for inspiration?
        </h2>
        <p className="mt-3 text-pretty text-copy-16 text-gray-900">
          Start with one of these eve templates and make it your own.
        </p>
        <div className="mt-8 grid gap-4 md:grid-cols-3">
          {templates.map(({ title, description, slug, image }) => (
            <article
              className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-gray-400 bg-background-100"
              key={title}
            >
              <Image
                alt={`${title} template preview`}
                className="aspect-[1200/630] w-full border-b border-gray-400 object-cover"
                height={630}
                sizes="(min-width: 768px) 33vw, 100vw"
                src={image}
                width={1200}
              />
              <div className="flex flex-1 flex-col p-5 lg:p-6">
                <h3 className="text-heading-20 text-gray-1000">{title}</h3>
                <p className="mt-2 mb-5 text-pretty text-copy-14 text-gray-900">{description}</p>
                <a
                  aria-label={`View the ${title} template`}
                  className="mt-auto inline-flex items-center gap-1.5 self-start text-label-14 font-medium text-gray-1000 underline-offset-4 hover:underline"
                  href={`${templateGalleryUrl}/${slug}`}
                >
                  View template <ArrowUpRight aria-hidden size={14} />
                </a>
              </div>
            </article>
          ))}
        </div>
      </section>

      <section aria-labelledby="faq" className={container}>
        <h2 className={heading} id="faq">
          FAQs
        </h2>
        <div className="mt-8 divide-y divide-gray-400 border-y border-gray-400">
          {faqs.map(([question, answer]) => (
            <details className="group" key={question}>
              <summary className="flex min-h-16 cursor-pointer list-none items-center justify-between gap-3 py-4 text-heading-16 text-gray-1000 [&::-webkit-details-marker]:hidden">
                <span className="min-w-0">{question}</span>
                <Plus
                  aria-hidden
                  className="shrink-0 text-gray-900 group-open:rotate-45"
                  size={18}
                />
              </summary>
              <p className="pb-6 pr-8 text-pretty text-copy-16 text-gray-900">{answer}</p>
            </details>
          ))}
        </div>
      </section>
    </main>
  );
}
