export function formatBytes(bytes) {
  if (bytes < 1_000) {
    return `${bytes} B`;
  }

  if (bytes < 1_000_000) {
    return `${(bytes / 1_000).toFixed(1)} kB`;
  }

  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

export function formatSignedCount(value) {
  return value > 0 ? `+${value}` : `${value}`;
}

export function formatSignedBytes(bytes) {
  if (bytes === 0) {
    return "0 B";
  }

  return `${bytes > 0 ? "+" : "-"}${formatBytes(Math.abs(bytes))}`;
}

export function formatSizeDelta(bytes) {
  const emoji = bytes > 0 ? "⚠️" : bytes < 0 ? "✅" : "➖";

  return `${formatSignedBytes(bytes)} ${emoji}`;
}

export function formatPercent(part, whole) {
  if (whole <= 0) {
    return "0.0%";
  }

  return `${((part / whole) * 100).toFixed(1)}%`;
}

export function formatRatioPercent(ratio) {
  if (!Number.isFinite(ratio)) {
    return "new";
  }

  return `${(ratio * 100).toFixed(1)}%`;
}

export function pluralize(count, noun, pluralNoun = `${noun}s`) {
  return `${count} ${count === 1 ? noun : pluralNoun}`;
}

export function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function renderDetails(summary, lines) {
  return ["<details>", `<summary>${summary}</summary>`, "", ...lines, "</details>", ""];
}

export function renderMarkdownTable(headers, rows, numericColumnsFrom = headers.length) {
  const row = (cells) => `| ${cells.join(" | ")} |`;
  return [
    row(headers),
    row(headers.map((_, index) => (index >= numericColumnsFrom ? "---:" : "---"))),
    ...rows.map(row),
  ];
}

export function prettyJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}
