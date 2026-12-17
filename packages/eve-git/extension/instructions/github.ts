import { defineDynamic, defineInstructions } from "eve/instructions";

import extension from "../extension.ts";
import { githubInstructions } from "../lib/github-guidance.ts";

export default defineDynamic(() =>
  defineInstructions({
    content: githubInstructions(
      extension.config.github !== undefined,
      extension.config.github?.principalType === "user",
      extension.config.github?.signedPush === true,
    ),
  }),
);
