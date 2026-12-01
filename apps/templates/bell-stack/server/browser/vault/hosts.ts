/** The hosts 1Password may autofill for an item, honoring its "never" autofill policy. */
export function autofillHosts(
  sites: readonly { url: string; autofillBehavior?: string | undefined }[],
): string[] {
  return [
    ...new Set(
      sites.flatMap((site) => {
        if (site.autofillBehavior?.toLowerCase() === "never") return [];
        try {
          const host = new URL(site.url).hostname.toLowerCase();
          return host ? [host] : [];
        } catch {
          return [];
        }
      }),
    ),
  ];
}
