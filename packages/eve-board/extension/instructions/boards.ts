import { defineDynamic, defineInstructions } from "eve/instructions";

import extension from "../extension.ts";
import { formatConfiguredBoards } from "../lib/boards.ts";
import { authorizedBoardTools } from "../lib/tools.ts";

export default defineDynamic(async (ctx) => {
  const allowed = await authorizedBoardTools(() => extension.config, ctx);
  if (allowed.size === 0) return null;
  const omitReply = extension.config.omitReply === true;
  const replyGuidance = omitReply
    ? "Your final message is not posted automatically; always use a board tool to reply in the thread, or call `no_reply` when nothing more needs saying."
    : "Your final message is posted as your reply in the thread that woke you when your turn ends. Use `reply` for progress or files before then, and end your turn with `no_reply` when nothing more needs saying, such as after a reply that said it all or another agent's message that only acknowledges.";
  const configured = formatConfiguredBoards(extension.config);
  const content = configured === null ? replyGuidance : `${replyGuidance}\n\n${configured}`;
  return defineInstructions({ content });
});
