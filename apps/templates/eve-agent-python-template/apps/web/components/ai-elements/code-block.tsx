"use client";

import type { HTMLAttributes } from "react";
import { useEffect, useMemo, useState } from "react";
import type { BundledLanguage, BundledTheme, HighlighterGeneric, ThemedToken } from "shiki";
import { createHighlighter } from "shiki";

import { cn } from "@/lib/utils";

// Shiki uses bitflags for font styles: 1=italic, 2=bold, 4=underline
// oxlint-disable-next-line eslint(no-bitwise)
const isItalic = (fontStyle: number | undefined) => fontStyle && fontStyle & 1;
// oxlint-disable-next-line eslint(no-bitwise)
const isBold = (fontStyle: number | undefined) => fontStyle && fontStyle & 2;
const isUnderline = (fontStyle: number | undefined) =>
  // oxlint-disable-next-line eslint(no-bitwise)
  fontStyle && fontStyle & 4;

interface TokenizedCode {
  tokens: ThemedToken[][];
  fg: string;
  bg: string;
}

/**
 * Props of the code block.
 */
export type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language: BundledLanguage;
};

// Highlighter cache (singleton per language)
const highlighterCache = new Map<
  string,
  Promise<HighlighterGeneric<BundledLanguage, BundledTheme>>
>();

// Token cache
const tokenCache = new Map<string, TokenizedCode>();

const getHighlighter = (
  language: BundledLanguage,
): Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> => {
  const cached = highlighterCache.get(language);
  if (cached) {
    return cached;
  }

  const highlighterPromise = createHighlighter({
    langs: [language],
    themes: ["github-light", "github-dark"],
  });

  highlighterCache.set(language, highlighterPromise);
  return highlighterPromise;
};

const highlightTokens = async (code: string, language: BundledLanguage): Promise<TokenizedCode> => {
  const cacheKey = `${language}\u0000${code}`;
  const cached = tokenCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const highlighter = await getHighlighter(language);
  const availableLanguages = highlighter.getLoadedLanguages();
  const result = highlighter.codeToTokens(code, {
    lang: availableLanguages.includes(language) ? language : "text",
    themes: {
      dark: "github-dark",
      light: "github-light",
    },
  });

  const tokenized: TokenizedCode = {
    bg: result.bg ?? "transparent",
    fg: result.fg ?? "inherit",
    tokens: result.tokens,
  };

  tokenCache.set(cacheKey, tokenized);
  return tokenized;
};

// Rendered until the highlighter loads, so the code is readable immediately.
const createRawTokens = (code: string): TokenizedCode => ({
  bg: "transparent",
  fg: "inherit",
  tokens: code
    .split("\n")
    .map((line) => (line === "" ? [] : [{ color: "inherit", content: line } as ThemedToken])),
});

const TokenSpan = ({ token }: { token: ThemedToken }) => (
  <span
    className="dark:!bg-[var(--shiki-dark-bg)] dark:!text-[var(--shiki-dark)]"
    style={{
      backgroundColor: token.bgColor,
      color: token.color,
      fontStyle: isItalic(token.fontStyle) ? "italic" : undefined,
      fontWeight: isBold(token.fontStyle) ? "bold" : undefined,
      textDecoration: isUnderline(token.fontStyle) ? "underline" : undefined,
      ...token.htmlStyle,
    }}
  >
    {token.content}
  </span>
);

const LineSpan = ({ tokens }: { tokens: ThemedToken[] }) => (
  <span className="block">
    {tokens.length === 0
      ? "\n"
      : tokens.map((token, index) => <TokenSpan key={index} token={token} />)}
  </span>
);

/**
 * A read-only code block with Shiki highlighting, using one highlighter per
 * language for the whole page.
 */
export const CodeBlock = ({ code, language, className, style, ...props }: CodeBlockProps) => {
  const rawTokens = useMemo(() => createRawTokens(code), [code]);
  const [highlighted, setHighlighted] = useState<{
    readonly code: string;
    readonly language: string;
    readonly tokenized: TokenizedCode;
  }>();

  useEffect(() => {
    let cancelled = false;
    highlightTokens(code, language)
      // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-then)
      .then((tokenized) => {
        if (!cancelled) {
          setHighlighted({ code, language, tokenized });
        }
      })
      // oxlint-disable-next-line eslint-plugin-promise(prefer-await-to-then)
      .catch((error: unknown) => {
        console.error("Failed to highlight code:", error);
      });
    return () => {
      cancelled = true;
    };
  }, [code, language]);

  const tokenized =
    highlighted?.code === code && highlighted.language === language
      ? highlighted.tokenized
      : rawTokens;

  return (
    <div
      className={cn(
        "group bg-background text-foreground relative w-full overflow-hidden rounded-md border",
        className,
      )}
      data-language={language}
      style={{ containIntrinsicSize: "auto 200px", contentVisibility: "auto", ...style }}
      {...props}
    >
      <div className="relative overflow-auto">
        <pre
          className="m-0 p-4 text-sm dark:!bg-[var(--shiki-dark-bg)] dark:!text-[var(--shiki-dark)]"
          style={{ backgroundColor: tokenized.bg, color: tokenized.fg }}
        >
          <code className="font-mono text-sm">
            {tokenized.tokens.map((tokens, index) => (
              <LineSpan key={index} tokens={tokens} />
            ))}
          </code>
        </pre>
      </div>
    </div>
  );
};
