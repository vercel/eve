const CLI_TELEMETRY_COMMANDS = new Map<string, string>([
  ["acp", "acp"],
  ["add", "add"],
  ["build", "build"],
  ["deploy", "deploy"],
  ["dev", "dev"],
  ["eval", "eval"],
  ["extension", "extension"],
  ["extension:build", "extension:build"],
  ["extension:init", "extension:init"],
  ["info", "info"],
  ["init", "init"],
  ["integration", "integration"],
  ["integration:connect", "integration:connect"],
  ["integration:setup", "integration:setup"],
  ["remote", "remote"],
  ["remote:connect", "remote:connect"],
  ["remote:info", "remote:info"],
  ["link", "link"],
  ["logs", "logs:show"],
  ["logs:list", "logs:list"],
  ["logs:show", "logs:show"],
  ["registry", "registry"],
  ["registry:add", "registry:add"],
  ["registry:list", "registry:list"],
  ["registry:search", "registry:search"],
  ["registry:view", "registry:view"],
  ["set", "set"],
  ["set:model", "set:model"],
  ["start", "start"],
  ["telemetry", "telemetry"],
  ["telemetry:disable", "telemetry:disable"],
  ["telemetry:enable", "telemetry:enable"],
  ["telemetry:status", "telemetry:status"],
  ["traces", "traces"],
  ["traces:list", "traces:list"],
  ["traces:show", "traces:show"],
]);

export const cliTelemetryCommandPaths = new Set(CLI_TELEMETRY_COMMANDS.keys());

export const internalCliCommandPaths = new Set(["telemetry:flush"]);

export function canonicalCommand(argv: readonly string[]): string {
  const firstArgument = argv[0];
  if (firstArgument === "--help" || firstArgument === "-h") return "help";
  if (firstArgument === "--version" || firstArgument === "-V") return "version";

  const commandIndex = argv.findIndex((argument) => !argument.startsWith("-"));
  const command = argv[commandIndex];
  if (command === undefined || /^https?:\/\//.test(command)) return "dev";

  const nested = argv.slice(commandIndex + 1).find((argument) => !argument.startsWith("-"));
  if (nested !== undefined) {
    const normalizedNested = nested === "ls" ? "list" : nested;
    const nestedCommand = CLI_TELEMETRY_COMMANDS.get(`${command}:${normalizedNested}`);
    if (nestedCommand !== undefined) return nestedCommand;
  }
  if (command === "logs" || command === "traces") return `${command}:show`;
  return CLI_TELEMETRY_COMMANDS.get(command) ?? "unknown";
}
