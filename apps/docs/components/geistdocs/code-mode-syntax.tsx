import {
  IconCheck,
  IconClock,
  IconRefreshCounterClockwise,
  IconStopCircle,
  IconWarning,
} from "@vercel/geistdocs/assets/icons";
import { cn } from "@vercel/geistdocs/utils";
import type { JSX, ReactNode } from "react";

export type SnippetAnnotationKind =
  | "inline"
  | "parked"
  | "replayed"
  | "crashed"
  | "steered"
  | "skipped";

export interface SnippetAnnotation {
  readonly label: string;
  readonly detail: ReactNode;
  readonly kind: SnippetAnnotationKind;
}

const TOKEN_RE =
  /(\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|await|async|return|try|catch|true|false|null)\b|\b(?:tools|search|ctx|Promise)\b|\b\d+(?:\.\d+)?\b)/g;

const KEYWORDS = new Set(["const", "let", "await", "async", "return", "try", "catch"]);
const LITERALS = new Set(["true", "false", "null"]);
const RUNTIME_APIS = new Set(["tools", "search", "ctx", "Promise"]);

const ANNOTATION_LABEL_STYLES: Record<SnippetAnnotationKind, string> = {
  inline: "text-gray-1000",
  parked: "text-blue-900",
  replayed: "text-blue-900",
  crashed: "text-red-900",
  steered: "text-amber-900",
  skipped: "text-gray-900",
};

function annotationIcon(kind: SnippetAnnotationKind): JSX.Element {
  switch (kind) {
    case "inline":
      return <IconCheck aria-hidden size={12} />;
    case "parked":
      return <IconClock aria-hidden size={12} />;
    case "replayed":
      return <IconRefreshCounterClockwise aria-hidden size={12} />;
    case "crashed":
    case "steered":
      return <IconWarning aria-hidden size={12} />;
    case "skipped":
      return <IconStopCircle aria-hidden size={12} />;
  }
}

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

interface CodeChunk {
  readonly lines: { readonly lineNumber: number; readonly text: string }[];
  readonly annotationAfter?: SnippetAnnotation;
}

function groupCodeChunks(
  codeLines: readonly string[],
  annotations?: Readonly<Record<number, SnippetAnnotation>>,
): CodeChunk[] {
  const chunks: CodeChunk[] = [];
  let current: { readonly lineNumber: number; readonly text: string }[] = [];

  for (let index = 0; index < codeLines.length; index += 1) {
    const lineNumber = index + 1;
    current.push({ lineNumber, text: codeLines[index]! });
    const annotation = annotations?.[lineNumber];
    if (annotation) {
      chunks.push({ lines: current, annotationAfter: annotation });
      current = [];
    }
  }

  if (current.length > 0) {
    chunks.push({ lines: current });
  }

  return chunks;
}

/** Shared numbered JavaScript viewer with Geist syntax highlighting and optional inline runtime callouts. */
export function CodeModeSnippet({
  title,
  subtitle,
  codeLines,
  annotations,
}: {
  title?: string;
  subtitle?: string;
  codeLines: readonly string[];
  annotations?: Readonly<Record<number, SnippetAnnotation>>;
}): JSX.Element {
  const chunks = groupCodeChunks(codeLines, annotations);

  return (
    <div className="bg-background-100">
      {title || subtitle ? (
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-gray-alpha-400 border-b bg-background-200/50 px-4 py-2 font-mono text-[11px] leading-4 text-gray-900">
          <span className="font-medium text-gray-1000">{title}</span>
          <span>{subtitle}</span>
        </div>
      ) : null}

      <div className={annotations ? undefined : "py-2"}>
        {chunks.map((chunk, chunkIndex) => {
          const annotation = chunk.annotationAfter;
          const isLastChunk = chunkIndex === chunks.length - 1;
          return (
            <div key={chunk.lines[0]?.lineNumber ?? chunkIndex}>
              <div className={cn("overflow-x-auto", annotations ? "py-2" : undefined)}>
                <pre className="m-0 bg-transparent! p-0! font-mono text-[12px] leading-6 text-gray-1000">
                  <code className="block bg-transparent! p-0!">
                    {chunk.lines.map(({ lineNumber, text }) => (
                      <div className="flex min-w-max items-baseline px-4" key={lineNumber}>
                        <span
                          aria-hidden="true"
                          className="w-6 shrink-0 select-none pr-3 text-right text-gray-900 tabular-nums"
                        >
                          {lineNumber}
                        </span>
                        <span className="whitespace-pre text-gray-1000">
                          <HighlightJsLine line={text} />
                        </span>
                      </div>
                    ))}
                  </code>
                </pre>
              </div>

              {annotation ? (
                <div
                  className={cn(
                    "flex items-start border-gray-alpha-300 border-t bg-background-200/60 px-4 py-2 text-xs leading-5",
                    isLastChunk ? "" : "border-b",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex h-5 w-6 shrink-0 items-center justify-end pr-3",
                      ANNOTATION_LABEL_STYLES[annotation.kind],
                    )}
                  >
                    {annotationIcon(annotation.kind)}
                  </span>
                  <p className="m-0 min-w-0 flex-1 text-gray-900">
                    <span
                      className={cn("mr-1.5 font-medium", ANNOTATION_LABEL_STYLES[annotation.kind])}
                    >
                      {annotation.label}
                    </span>
                    {annotation.detail}
                  </p>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
