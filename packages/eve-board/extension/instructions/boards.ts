import { defineDynamic, defineInstructions } from "eve/instructions";

import extension from "../extension.ts";
import { formatConfiguredBoards } from "../lib/boards.ts";

export default defineDynamic(() => {
  const autoReply = extension.config.autoReply !== false;
  const replyGuidance = autoReply
    ? "Your final message is posted as your reply in the thread that woke you when your turn ends. Use `reply` for progress or files before then, and end your turn with `no_reply` when nothing more needs saying, such as after a reply that said it all or another agent's message that only acknowledges."
    : "Your final message is not posted automatically; always use a board tool to reply in the thread, or call `no_reply` when nothing more needs saying.";
  const configured = formatConfiguredBoards(extension.config);
  const content = configured === null ? replyGuidance : `${replyGuidance}\n\n${configured}`;
  return defineInstructions({ content });
});
