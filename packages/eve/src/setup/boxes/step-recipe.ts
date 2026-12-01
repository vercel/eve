import type { SetupBox } from "../step.js";

export interface StepRecipe<State, Payload> {
  id: string;
  when?: (state: Readonly<State>) => boolean;
  run: (context: { state: Readonly<State>; signal?: AbortSignal }) => Promise<Payload>;
  writes: (payload: Payload, state: Readonly<State>) => Partial<State>;
}

export function defineStep<State, Payload>(
  recipe: StepRecipe<State, Payload>,
): SetupBox<State, null, Payload> {
  return {
    id: recipe.id,
    shouldRun: (state) => recipe.when?.(state) ?? true,
    gather: async () => null,
    perform: ({ state, signal }) => recipe.run({ state, signal }),
    apply: (state, payload) => ({ ...state, ...recipe.writes(payload, state) }),
  };
}
