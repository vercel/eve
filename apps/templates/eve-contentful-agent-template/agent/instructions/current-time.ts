import { defineDynamic, defineInstructions } from "eve/instructions";

/**
 * Appends a UTC time reference to conversation history at each turn.
 *
 * @returns Dynamic user-role instructions resolved when each turn starts.
 * @remarks
 * Previous timestamps remain unchanged, preserving the existing prompt
 * prefix for caching. The timestamp represents turn start, not a live clock.
 */
export const currentTimeInstructions = () =>
  defineDynamic(async (ctx) => {
    const startedAt = await ctx.memo(
      ["turn-started", ctx.turn?.id ?? null],
      () => ctx.now.toISOString()
    );
    return defineInstructions({
      content: `Current date and time: ${startedAt} (UTC).`,
      role: "user",
    });
  });

export default currentTimeInstructions();
