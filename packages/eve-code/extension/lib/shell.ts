import type { SandboxCommandResult } from "eve/sandbox";

const MAX_DETAIL_CHARS = 8_000;

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function commandFailureDetail(result: SandboxCommandResult): string {
  const streams = [boundedStream("stdout", result.stdout), boundedStream("stderr", result.stderr)];
  return (
    streams.filter((stream): stream is string => stream !== undefined).join("\n") ||
    "no command output"
  );
}

function boundedStream(name: "stderr" | "stdout", output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_DETAIL_CHARS) return `${name}:\n${trimmed}`;
  return `${name} (last ${MAX_DETAIL_CHARS} characters):\n${trimmed.slice(-MAX_DETAIL_CHARS)}`;
}
