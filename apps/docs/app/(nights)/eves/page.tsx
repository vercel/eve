import { LogoIconVercelSvg } from "@vercel/geistdocs/assets/logos/logo-icon-vercel-svg";
import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { JsonLd } from "@/components/geistdocs/json-ld";
import { eventsStructuredData } from "@/lib/geistdocs/structured-data";
import { NightsGalaxy } from "../nights/nights-galaxy";

const title = "eve eves";
const description =
  "eve eves are hands-on gatherings where developers come together to build the agents of tomorrow with eve and Vercel. The event pairs a practical, guided build with open networking, demos, and direct product feedback. You’ll leave with a working eve agent, new connections, and a clearer path from idea to production.";
const ogImage = {
  url: "/eve-nights-og.png",
  width: 4800,
  height: 2512,
  alt: "eve community nights",
};

export const metadata: Metadata = {
  title,
  description,
  alternates: {
    canonical: "/eves",
  },
  openGraph: {
    title,
    description,
    url: "/eves",
    images: [ogImage],
  },
  twitter: {
    card: "summary_large_image",
    title,
    description,
    images: [ogImage],
  },
};

export const viewport: Viewport = {
  colorScheme: "dark",
  themeColor: "#000000",
};

const events = [
  {
    city: "San Francisco",
    date: "Thursday, August 27, 5:30 PM PDT",
    startDate: "2026-08-27T17:30:00-07:00",
    href: "https://luma.com/eveSF",
  },
  {
    city: "New York",
    date: "Thursday, September 10, 5:30 PM EDT",
    startDate: "2026-09-10T17:30:00-04:00",
    href: "https://luma.com/eveNY",
  },
  {
    city: "London",
    date: "Tuesday, September 15, 5:30 PM BST",
    startDate: "2026-09-15T17:30:00+01:00",
    href: "https://luma.com/eveLDN",
  },
] as const;

const LogoPlaceholder = ({ target = false }: { target?: boolean }) => (
  <div
    data-galaxy-logo-target={target ? "" : undefined}
    aria-hidden="true"
    className="aspect-[169/53] w-[calc(100vw-64px)] max-w-[540px] min-[740px]:w-full"
  />
);

const NightsPage = () => (
  <div
    data-nights-route
    data-shader-state="loading"
    className="relative h-lvh overflow-hidden bg-black text-white"
  >
    <JsonLd
      data={eventsStructuredData(
        events.map((event) => ({
          locationName: event.city,
          name: `eve eves – ${event.city}`,
          startDate: event.startDate,
          url: event.href,
        })),
      )}
    />
    <div className="pointer-events-none fixed inset-0" aria-hidden="true">
      <div className="mx-auto grid h-full w-full max-w-6xl grid-cols-1 grid-rows-[40svh_1fr] min-[740px]:grid-cols-2 min-[740px]:grid-rows-1">
        <div className="relative flex h-full items-center justify-center p-4">
          <NightsGalaxy />
          <LogoPlaceholder target />
        </div>
      </div>
    </div>

    <div className="relative mx-auto grid h-lvh w-full max-w-6xl grid-cols-1 grid-rows-[40svh_1fr] min-[740px]:grid-cols-2 min-[740px]:grid-rows-1">
      <div className="flex min-h-0 items-center justify-center p-4" aria-hidden="true">
        <LogoPlaceholder />
      </div>
      <main className="flex min-h-0 items-start px-4 pt-12 pb-4 min-[740px]:items-center min-[740px]:p-4">
        <div className="mx-auto flex w-full max-w-md flex-col justify-center gap-12">
          <h1 className="sr-only">eve eves</h1>
          <div
            data-nights-animated
            className="grid w-full grid-cols-3 items-center animate-[eve-nights-rise_700ms_ease-out_both]"
          >
            <span className="justify-self-start font-mono text-[14px] text-white/60">eve eves</span>
            <Link
              aria-label="back to eve.dev"
              className="justify-self-center text-white transition-opacity hover:opacity-70 [&>svg]:size-8"
              href="/"
            >
              <LogoIconVercelSvg size={32} />
            </Link>
            <span className="justify-self-end font-mono text-[14px] text-white/60">2026</span>
          </div>

          <div className="-mx-3 flex w-[calc(100%+24px)] flex-col gap-2">
            {events.map((event, index) => (
              <a
                key={event.city}
                data-nights-animated
                className="group flex w-full touch-manipulation items-end justify-between rounded px-3 py-3 transition-colors hover:bg-white/5 focus-visible:bg-white/10 focus-visible:outline-none animate-[eve-nights-rise_700ms_ease-out_both]"
                href={event.href}
                rel="noreferrer"
                style={{ animationDelay: `${120 + index * 100}ms` }}
                target="_blank"
              >
                <span className="flex min-w-0 flex-col gap-0.5 pr-4">
                  <span className="font-mono text-[14px] font-medium text-white">{event.city}</span>
                  <span className="font-mono text-[12px] text-white/60 transition-colors group-hover:text-white group-focus-visible:text-white min-[440px]:text-[13px]">
                    {event.date}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-[14px] text-white/60 transition-colors group-hover:text-white group-focus-visible:text-white group-focus-visible:underline group-focus-visible:underline-offset-4">
                  RSVP<span aria-hidden="true">›</span>
                </span>
              </a>
            ))}
          </div>
        </div>
      </main>
    </div>
  </div>
);

export default NightsPage;
