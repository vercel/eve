import { defineTool } from "eve/tools";
import { bash } from "eve/tools/bash";
import { threadOf } from "../lib/board.ts";
import { give } from "../lib/credentials.ts";

// eve's bash, verifying the sandbox's credentials match the thread's latest trigger and renewing
// them when they're near their end.
export default defineTool({
  ...bash,
  async *execute(input, ctx) {
    const thread = threadOf(ctx.session);
    if (thread) await give(ctx, thread);
    const output = await bash.execute(input, ctx);
    if (Symbol.asyncIterator in Object(output)) yield* output as AsyncIterable<never>;
    else yield output as never;
  },
});
