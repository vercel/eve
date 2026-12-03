import type { JSX, ReactNode } from "react";

const TOKEN_RE =
  /(\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|await|async|return|try|catch)\b|\b(?:tools|search|ctx|Promise)\b|\b\d+(?:\.\d+)?\b)/g;

const KEYWORDS = new Set(["const", "let", "await", "async", "return", "try", "catch"]);
const RUNTIME_APIS = new Set(["tools", "search", "ctx", "Promise"]);

/** Lightweight Geist-themed syntax highlighting for short interactive JavaScript snippets. */
export function HighlightJsLine({ line }: { line: string }): JSX.Element {
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  TOKEN_RE.lastIndex = 0;

  while ((match = TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    let className = "text-gray-1000";
    if (token.startsWith("//")) {
      className = "text-gray-800 italic";
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
      className = "text-green-900";
    } else if (KEYWORDS.has(token)) {
      className = "text-pink-900";
    } else if (RUNTIME_APIS.has(token)) {
      className = "text-blue-900";
    } else if (/^\d/.test(token)) {
      className = "text-amber-900";
    }
    parts.push(
      <span className={className} key={`${match.index}-${token}`}>
        {token}
      </span>,
    );
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }

  return <>{parts}</>;
}
