import "../global.css";
import { Footer } from "@vercel/geistdocs/footer";
import { Navbar } from "@vercel/geistdocs/navbar";
import type { Metadata } from "next";
import { GeistdocsProvider } from "@/components/geistdocs/provider";
import { siteAlternateTypes } from "@/lib/geistdocs/canonical";
import { config } from "@/lib/geistdocs/config";
import { mono, sans } from "@/lib/geistdocs/fonts";
import { staticOgImageObject } from "@/lib/geistdocs/og";
import { supportedLanguages } from "@/lib/geistdocs/languages";
import { rootTitleMetadata, siteName } from "@/lib/geistdocs/metadata-title";
import { getRootLang } from "@/lib/geistdocs/root-params";
import { getSiteOrigin } from "@/lib/geistdocs/url";
import { cn } from "@/lib/utils";

const defaultDescription =
  "eve is an open-source agent framework for durable, long-running work. Build, govern, and evolve enterprise-grade agents that can scale.";

export const metadata: Metadata = {
  metadataBase: new URL(getSiteOrigin()),
  title: rootTitleMetadata,
  description: defaultDescription,
  icons: {
    apple: "/apple-touch-icon.png",
  },
  alternates: {
    types: siteAlternateTypes,
  },
  openGraph: {
    siteName,
    locale: "en_US",
    type: "website",
    description: defaultDescription,
    images: [staticOgImageObject],
  },
  robots: {
    index: true,
    follow: true,
  },
  twitter: {
    card: "summary_large_image",
    site: "@eve",
    creator: "@vercel",
    description: defaultDescription,
    images: [staticOgImageObject],
  },
};

export const generateStaticParams = () => supportedLanguages.map((lang) => ({ lang }));

const Layout = async ({ children }: LayoutProps<"/[lang]">) => {
  const lang = await getRootLang();

  return (
    <html
      className={cn(sans.variable, mono.variable, "antialiased")}
      lang={lang}
      suppressHydrationWarning
    >
      <body>
        <GeistdocsProvider basePath={config.basePath} lang={lang}>
          <Navbar config={config} />
          {children}
          <Footer />
        </GeistdocsProvider>
      </body>
    </html>
  );
};

export default Layout;
