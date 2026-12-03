import { cn } from "@vercel/geistdocs/utils";
import type { JSX, ReactNode } from "react";
import type { LineBadge, LineBadgeTone } from "@/lib/geistdocs/code-mode-diagrams";

const TOKEN_RE =
  /(\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|await|async|return|try|catch|true|false|null)\b|\b(?:tools|search|ctx|Promise)\b|\b\d+(?:\.\d+)?\b)/g;

const KEYWORDS = new Set(["const", "let", "await", "async", "return", "try", "catch"]);
const LITERALS = new Set(["true", "false", "null"]);
const RUNTIME_APIS = new Set(["tools", "search", "ctx", "Promise"]);

const LINE_BADGE_STYLES: Record<LineBadgeTone, string> = {
  completed: "border-green-400 bg-green-100 text-green-900",
  parked: "border-blue-400 bg-background-100 text-blue-900",
  replayed: "border-blue-400 bg-background-100 text-blue-900",
  abandoned: "border-red-400 bg-red-100 text-red-900",
  rejected: "border-amber-400 bg-amber-100 text-amber-900",
  steered: "border-amber-400 bg-amber-100 text-amber-900",
};

function renderTemplateLiteral(token: string, baseKey: number): ReactNode[] {
  const out: ReactNode[] = [];
  const interpRe = /\$\{([^}]*)\}/g;
  let last = 0;
  for (const match of token.matchAll(interpRe)) {
    const start = match.index ?? 0;
    if (start > last) {
      out.push(
        <span className="text-green-900" key={`${baseKey}-s-${last}`}>
          {token.slice(last, start)}
        </span>,
      );
    }
    out.push(
      <span className="text-blue-900" key={`${baseKey}-i-${start}`}>
        {match[0]}
      </span>,
    );
    last = start + match[0].length;
  }
  if (last < token.length) {
    out.push(
      <span className="text-green-900" key={`${baseKey}-e-${last}`}>
        {token.slice(last)}
      </span>,
    );
  }
  return out;
}

/** Lightweight Geist-themed syntax highlighting for interactive JavaScript snippets. */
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
        <span className="text-green-900" key={start}>
          {token}
        </span>,
      );
    } else if (!isMemberOrKey && KEYWORDS.has(token)) {
      parts.push(
        <span className="text-pink-900" key={start}>
          {token}
        </span>,
      );
    } else if (!isMemberOrKey && RUNTIME_APIS.has(token)) {
      parts.push(
        <span className="text-blue-900" key={start}>
          {token}
        </span>,
      );
    } else if ((!isMemberOrKey && LITERALS.has(token)) || /^\d/.test(token)) {
      parts.push(
        <span className="text-amber-900" key={start}>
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

/** Shared numbered JavaScript viewer with active line highlights and responsive status badges. */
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
    <div className="bg-background-100">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-alpha-400 bg-background-200/70 px-4 py-1.5 font-mono text-[11px] leading-4 text-gray-900">
        <span>{title}</span>
        <span>{subtitle}</span>
      </div>

      {mobileBadges.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 border-b border-gray-alpha-400 bg-background-200/40 px-4 py-2 md:hidden">
          {mobileBadges.map(({ line, badge }) => (
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] leading-4",
                LINE_BADGE_STYLES[badge.tone],
              )}
              key={line}
            >
              <span className="tabular-nums">L{line}</span>
              <span>{badge.label}</span>
            </span>
          ))}
        </div>
      ) : null}

      <div className="overflow-x-auto py-2.5">
        <pre className="m-0 bg-transparent! p-0! font-mono text-[12px] leading-6 text-gray-1000">
          <code className="block bg-transparent! p-0!">
            {codeLines.map((line, index) => {
              const lineNumber = index + 1;
              const isLinked = linkedLine === lineNumber;
              const isActive = activeLines.has(lineNumber);
              const badge = lineBadges?.[lineNumber];
              return (
                <div
                  className={cn(
                    "flex min-w-max items-center justify-between gap-4 px-4 transition-colors motion-reduce:transition-none",
                    isLinked
                      ? "bg-blue-200/60 shadow-[inset_3px_0_0_0_var(--ds-blue-800)]"
                      : isActive
                        ? "bg-blue-100/70 shadow-[inset_2px_0_0_0_var(--ds-blue-800)]"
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
                    <span className="whitespace-pre">
                      <HighlightJsLine line={line} />
                    </span>
                  </span>
                  {badge ? (
                    <span
                      className={cn(
                        "hidden shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] leading-4 md:inline-flex",
                        LINE_BADGE_STYLES[badge.tone],
                      )}
                    >
                      {badge.label}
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
