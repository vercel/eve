import type { Metadata } from "next";

export const canonicalRoutes = {
  home: "/",
  benchmarks: "/benchmarks",
  challenge: "/challenge",
  changelog: "/changelog",
  eves: "/eves",
  integrations: "/integrations",
} as const;

export const integrationPath = (slug: string): string => `${canonicalRoutes.integrations}/${slug}`;

export const useCasePath = (slug: string): string => `/use-cases/${slug}`;

export const canonicalPathname = (value: string): string => {
  const pathname = value.split(/[?#]/, 1)[0] || canonicalRoutes.home;
  if (!pathname.startsWith("/") || pathname.startsWith("//")) {
    throw new Error(`Canonical path must be site-relative: ${value}`);
  }
  return pathname;
};

export const siteAlternateTypes = {
  "application/rss+xml": "/rss.xml",
} as const;

export const canonicalAlternates = (
  pathname: string,
  alternates?: Metadata["alternates"],
): NonNullable<Metadata["alternates"]> => ({
  ...alternates,
  canonical: canonicalPathname(pathname),
  types: {
    ...siteAlternateTypes,
    ...alternates?.types,
  },
});
