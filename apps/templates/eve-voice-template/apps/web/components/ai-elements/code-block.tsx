"use client";

import { cn } from "@/lib/utils";
import type { BundledLanguage, Highlighter } from "shiki";
import type { CSSProperties, HTMLAttributes } from "react";
import { useEffect, useState } from "react";

type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language: BundledLanguage;
  showLineNumbers?: boolean;
};

type Token = {
  content: string;
  color?: string;
  fontStyle?: number;
};

const highlighterCache = new Map<BundledLanguage, Promise<Highlighter>>();

const loadHighlighter = (language: BundledLanguage): Promise<Highlighter> => {
  let highlighter = highlighterCache.get(language);
  if (highlighter === undefined) {
    highlighter = import("shiki").then(({ createHighlighter }) =>
      createHighlighter({ langs: [language], themes: ["github-light", "github-dark"] }),
    );
    highlighterCache.set(language, highlighter);
  }
  return highlighter;
};

const plainTokens = (code: string): Token[][] =>
  code.split("\n").map((line) => (line === "" ? [] : [{ content: line }]));

/** Highlights `code`, starting with plain text so the block renders before shiki loads. */
const useHighlightedCode = (code: string, language: BundledLanguage) => {
  const [tokens, setTokens] = useState<Token[][] | undefined>();

  useEffect(() => {
    let cancelled = false;
    setTokens(undefined);
    void loadHighlighter(language)
      .then((highlighter) => {
        if (cancelled) return;
        const lang = highlighter.getLoadedLanguages().includes(language) ? language : "text";
        const result = highlighter.codeToTokens(code, {
          lang,
          themes: { dark: "github-dark", light: "github-light" },
        });
        setTokens(result.tokens as Token[][]);
      })
      .catch(() => {
        if (!cancelled) setTokens(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [code, language]);

  return tokens ?? plainTokens(code);
};

const tokenStyle = (token: Token): CSSProperties => ({
  color: token.color,
  fontStyle: token.fontStyle !== undefined && token.fontStyle & 1 ? "italic" : undefined,
  fontWeight: token.fontStyle !== undefined && token.fontStyle & 2 ? "bold" : undefined,
  textDecoration: token.fontStyle !== undefined && token.fontStyle & 4 ? "underline" : undefined,
});

/** A highlighted, horizontally scrollable code block. */
export const CodeBlock = ({
  code,
  language,
  showLineNumbers = false,
  className,
  children,
  ...props
}: CodeBlockProps) => {
  const lines = useHighlightedCode(code, language);

  return (
    <div
      className={cn(
        "group relative w-full overflow-hidden rounded-md border bg-background text-foreground",
        className,
      )}
      data-language={language}
      {...props}
    >
      {children}
      <div className="relative overflow-auto">
        <pre className="m-0 p-4 text-sm">
          <code
            className={cn(
              "font-mono text-sm",
              showLineNumbers && "[counter-increment:line_0] [counter-reset:line]",
            )}
          >
            {lines.map((line, lineIndex) => (
              <span
                className={cn(
                  "block",
                  showLineNumbers &&
                    "before:mr-4 before:inline-block before:w-8 before:font-mono before:text-right before:text-muted-foreground/50 before:select-none before:content-[counter(line)] before:[counter-increment:line]",
                )}
                key={lineIndex}
              >
                {line.length === 0
                  ? "\n"
                  : line.map((token, tokenIndex) => (
                      <span key={tokenIndex} style={tokenStyle(token)}>
                        {token.content}
                      </span>
                    ))}
              </span>
            ))}
          </code>
        </pre>
      </div>
    </div>
  );
};
