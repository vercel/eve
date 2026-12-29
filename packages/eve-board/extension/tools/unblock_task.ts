import extension from "../extension.ts";
import { defineBoardUnblockTaskTool, gateBoardTool } from "../lib/tools.ts";

function hasUnblockAuthorizer(config: typeof extension.config): boolean {
  if (config.authorizeUnblock !== undefined) return true;
  if (config.boards === undefined) return false;
  return Object.values(config.boards).some(
    (entry) => typeof entry === "object" && entry !== null && entry.authorizeUnblock !== undefined,
  );
}

/** Lifts a hold on a blocked board task by ID; hidden unless `authorizeUnblock` is configured. */
export default gateBoardTool(
  "unblock_task",
  () => extension.config,
  () =>
    hasUnblockAuthorizer(extension.config)
      ? defineBoardUnblockTaskTool(() => extension.config)
      : null,
);
