import { cn } from "@vercel/geistdocs/utils";
import type { JSX, ReactNode } from "react";
import type { LineBadge, LineBadgeTone } from "@/lib/geistdocs/code-mode-diagrams";

const TOKEN_RE =
  /(\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|await|async|return|try|catch|true|false|null)\b|\b(?:tools|search|ctx|Promise)\b|\b\d+(?:\.\d+)?\b)/g;

const KEYWORDS = new Set(["const", "let", "await", "async", "return", "try", "catch"]);
const LITERALS = new Set(["true", "false", "null"]);
const RUNTIME_APIS = new Set(["tools", "search", "ctx", "Promise"]);

const BADGE_MARKERS: Record<LineBadgeTone, { glyph: string; emphasized: boolean }> = {
  completed: { glyph: "✓", emphasized: true },
  parked: { glyph: "○", emphasized: false },
  replayed: { glyph: "↺", emphasized: true },
  abandoned: { glyph: "!", emphasized: true },
  rejected: { glyph: "×", emphasized: false },
  steered: { glyph: "×", emphasized: false },
};

function renderTemplateLiteral(token: string, baseKey: number): ReactNode[] {
  const out: ReactNode[] = [];
  const interpRe = /\$\{([^}]*)\}/g;
  let last = 0;
  for (const match of token.matchAll(interpRe)) {
    const start = match.index ?? 0;
    if (start > last) {
      out.push(
        <span className="text-gray-900" key={`${baseKey}-s-${last}`}>
          {token.slice(last, start)}
        </span>,
      );
    }
    out.push(
      <span className="font-medium text-gray-1000" key={`${baseKey}-i-${start}`}>
        {match[0]}
      </span>,
    );
    last = start + match[0].length;
  }
  if (last < token.length) {
    out.push(
      <span className="text-gray-900" key={`${baseKey}-e-${last}`}>
        {token.slice(last)}
      </span>,
    );
  }
  return out;
}

/** Monochrome Tufte-inspired typographic emphasis for interactive JavaScript snippets. */
export function HighlightJsLine({ line }: { line: string }): JSX.Element {
  const parts: ReactNode[] = [];
  let lastIndex = 0;

  for (const match of line.matchAll(TOKEN_RE)) {
    const start = match.index ?? 0;
    const token = match[0];
    if (start > lastIndex) {
      parts.push(line.slice(lastIndex, start));
    }

    const prevChar = start > 0 ? line[start - 1] : "";
    const afterSlice = line.slice(start + token.length);
    const isMemberOrKey = prevChar === "." || /^\s*:/.test(afterSlice);

    if (token.startsWith("//")) {
      parts.push(
        <span className="text-gray-900 italic" key={start}>
          {token}
        </span>,
      );
    } else if (token.startsWith("`")) {
      parts.push(...renderTemplateLiteral(token, start));
    } else if (token.startsWith('"') || token.startsWith("'")) {
      parts.push(
        <span className="text-gray-900" key={start}>
          {token}
        </span>,
      );
    } else if (!isMemberOrKey && (KEYWORDS.has(token) || RUNTIME_APIS.has(token))) {
      parts.push(
        <span className="font-semibold text-gray-1000" key={start}>
          {token}
        </span>,
      );
    } else if ((!isMemberOrKey && LITERALS.has(token)) || /^\d/.test(token)) {
      parts.push(
        <span className="font-medium text-gray-1000" key={start}>
          {token}
        </span>,
      );
    } else {
      parts.push(token);
    }

    lastIndex = start + token.length;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }

  return <>{parts}</>;
}

/** Shared hairline-framed JavaScript specimen with monochrome line highlights and margin annotations. */
export function CodeModeSnippet({
  title,
  subtitle,
  codeLines,
  activeLines,
  linkedLine,
  lineBadges,
  onHoverLine,
}: {
  title: string;
  subtitle: string;
  codeLines: readonly string[];
  activeLines: ReadonlySet<number>;
  linkedLine?: number | null;
  lineBadges?: Readonly<Record<number, LineBadge>>;
  onHoverLine?: (line: number | null) => void;
}): JSX.Element {
  const mobileBadges = lineBadges
    ? Object.entries(lineBadges).map(([line, badge]) => ({ line: Number(line), badge }))
    : [];

  return (
    <div className="border-gray-300 border-y bg-background-100">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-gray-200 border-b px-1 py-1.5 font-mono text-[11px] leading-4 text-gray-900">
        <span className="font-medium text-gray-1000">{title}</span>
        <span>{subtitle}</span>
      </div>

      {mobileBadges.length > 0 ? (
        <div className="flex flex-wrap gap-x-3 gap-y-1 border-gray-200 border-b px-1 py-2 font-mono text-[11px] leading-4 md:hidden">
          {mobileBadges.map(({ line, badge }) => {
            const marker = BADGE_MARKERS[badge.tone];
            return (
              <span
                className={cn(
                  "inline-flex items-center gap-1 tabular-nums",
                  marker.emphasized ? "font-medium text-gray-1000" : "text-gray-900",
                )}
                key={line}
              >
                <span aria-hidden="true">{marker.glyph}</span>
                <span>L{line}</span>
                <span>{badge.label}</span>
              </span>
            );
          })}
        </div>
      ) : null}

      <div className="overflow-x-auto py-2">
        <pre className="m-0 bg-transparent! p-0! font-mono text-[12px] leading-6 text-gray-1000">
          <code className="block bg-transparent! p-0!">
            {codeLines.map((line, index) => {
              const lineNumber = index + 1;
              const isLinked = linkedLine === lineNumber;
              const isActive = activeLines.has(lineNumber);
              const badge = lineBadges?.[lineNumber];
              const marker = badge ? BADGE_MARKERS[badge.tone] : null;
              return (
                <div
                  className={cn(
                    "flex min-w-max items-center justify-between gap-6 px-2 transition-colors motion-reduce:transition-none",
                    isLinked
                      ? "bg-gray-200/80 shadow-[inset_3px_0_0_0_var(--ds-gray-1000)]"
                      : isActive
                        ? "bg-gray-100/70 shadow-[inset_2px_0_0_0_var(--ds-gray-1000)]"
                        : "",
                  )}
                  key={lineNumber}
                  onMouseEnter={onHoverLine ? () => onHoverLine(lineNumber) : undefined}
                  onMouseLeave={onHoverLine ? () => onHoverLine(null) : undefined}
                >
                  <span className="flex items-baseline">
                    <span
                      aria-hidden="true"
                      className="w-6 shrink-0 select-none pr-3 text-right text-gray-900 tabular-nums"
                    >
                      {lineNumber}
                    </span>
                    <span className="whitespace-pre text-gray-1000">
                      <HighlightJsLine line={line} />
                    </span>
                  </span>
                  {badge && marker ? (
                    <span
                      className={cn(
                        "hidden shrink-0 items-center gap-1 font-mono text-[11px] leading-4 md:inline-flex",
                        marker.emphasized ? "font-medium text-gray-1000" : "text-gray-900",
                      )}
                    >
                      <span aria-hidden="true">{marker.glyph}</span>
                      <span>{badge.label}</span>
                    </span>
                  ) : null}
                </div>
              );
            })}
          </code>
        </pre>
      </div>
    </div>
  );
}
