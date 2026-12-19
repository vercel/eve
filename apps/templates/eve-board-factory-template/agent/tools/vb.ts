import { issueTurn } from "../lib/issue-intake.ts";
import { defineTool } from "eve/tools";
import { factory } from "../../app/api/board/[[...path]]/factory.ts";
import { threadOf } from "../lib/board.ts";
import { give } from "../lib/credentials.ts";
import { agentBoard, inputSchema, runVb } from "../lib/vb-tool.ts";

// The agent's vb tool: vb's board commands, from the function on the factory's own board handle,
// in one request each. There's no `vb` in the sandbox.

export default defineTool({
  description: `vb, the board's CLI, without the sandbox: runs one vb command (read, reply, react, label, typing, download, schedule, …) against the board and returns what vb prints. args are vb's arguments; ["help"] lists them all. --attach reads and download writes the sandbox's files.`,
  inputSchema,
  async execute(input, ctx) {
    const thread = threadOf(ctx.session);
    const work = issueTurn(ctx.session);
    if (work) {
      const [command, target, text] = input.args;
      const board = agentBoard(factory);
      if (!thread || target?.replace(/^#/, "") !== thread) return "Use the current thread only";
      if (work.source === "discussion" && command === "read")
        return JSON.stringify(await board.thread(thread));
      if (input.args.length !== 3 || !text) return "Use reply, react or typing with one argument";
      if (command === "reply") await board.reply(thread, text);
      else if (command === "react") await board.react(thread, text);
      else if (command === "typing") await board.typing(thread, text);
      else return "Unavailable in an issue session";
      return "Sent";
    }
    const output = await runVb(
      agentBoard(factory),
      input.args,
      () => ctx.getSandbox(),
      thread ?? ctx.session.id,
    );
    if (thread) await give(ctx, thread);
    return output;
  },
});
