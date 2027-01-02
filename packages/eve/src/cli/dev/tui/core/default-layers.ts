import { defineTui, type TuiCommand, type TuiDefinition } from "./define-tui.js";

export function formatTuiCommandsHelp(commands: ReadonlyMap<string, TuiCommand>): string {
  const entries = [...commands.entries()];
  const labels = entries.map(([name, cmd]) =>
    cmd.argumentHint === undefined ? `/${name}` : `/${name} ${cmd.argumentHint}`,
  );
  const width = Math.max(0, ...labels.map((label) => label.length));
  return entries
    .map(([, cmd], index) => `${labels[index]!.padEnd(width)}  ${cmd.description}`)
    .join("\n");
}

export const defaultTui: TuiDefinition = /*#__PURE__*/ defineTui({});
