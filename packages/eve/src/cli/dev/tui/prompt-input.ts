import { layoutPromptInput, visibleLine } from "./line-editor.js";
import type { Theme } from "./theme.js";
import { clipVisible, renderInputText, renderInputWithBlockCursor } from "#shared/terminal-text.js";

export interface PromptInputRowsInput {
  readonly text: string;
  readonly cursor: number;
  readonly width: number;
  readonly theme: Theme;
  readonly caretVisible: boolean;
  readonly ghost: string;
  readonly maxRows: number;
  placeholder?: string;
  inert?: boolean;
}

export function promptInputRows({
  text,
  cursor,
  width,
  theme,
  caretVisible,
  ghost,
  maxRows,
  placeholder,
  inert,
}: PromptInputRowsInput): string[] {
  const c = theme.colors;

  if (text.length === 0 && placeholder !== undefined) {
    const body = renderInputWithBlockCursor({
      ...visibleLine(
        { text: placeholder, cursor: 0 },
        Math.max(1, width - 3),
        theme.glyph.ellipsis,
      ),
      visible: caretVisible,
      inverse: c.inverse,
      render: (segment) => c.dim(renderInputText(segment)),
    });
    return [clipVisible(`${theme.glyph.prompt} ${body}`, width), ""];
  }

  const style = renderInputText;

  const layout = layoutPromptInput({ text, cursor });
  const visibleCount = Math.min(Math.max(1, maxRows), layout.rows.length);
  const top = Math.max(
    0,
    Math.min(layout.caretRow - visibleCount + 1, layout.rows.length - visibleCount),
  );
  const promptGlyph =
    inert === true
      ? c.dim(theme.glyph.prompt)
      : text.startsWith("/")
        ? theme.glyph.user
        : theme.glyph.prompt;
  const ellipsis = c.dim(theme.glyph.ellipsis);
  const budget = Math.max(1, width - 3);
  const out: string[] = [];
  for (let r = top; r < top + visibleCount; r += 1) {
    const row = layout.rows[r]!;
    let gutter = r === 0 ? promptGlyph : " ";
    if (r === top && top > 0) gutter = ellipsis;
    else if (r === top + visibleCount - 1 && top + visibleCount < layout.rows.length) {
      gutter = ellipsis;
    }

    let body: string;
    if (r === layout.caretRow) {
      const { before, under, after } = visibleLine(
        { text: row.text, cursor: layout.caretOffset },
        budget,
        theme.glyph.ellipsis,
      );
      body = renderInputWithBlockCursor({
        before,
        under,
        after,
        visible: caretVisible,
        inverse: c.inverse,
        render: style,
      });
      if (ghost.length > 0 && layout.rows.length === 1) body += ghost;
    } else {
      body = style(row.text);
    }
    out.push(clipVisible(`${gutter} ${body}`, width));
  }
  out.push("");
  return out;
}
