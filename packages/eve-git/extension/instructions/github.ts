import { defineDynamic, defineInstructions } from "eve/instructions";

import extension from "../extension.ts";
import { githubInstructions } from "../lib/github-guidance.ts";

export default defineDynamic(() => {
  const github = extension.config.github;
  const customProvider =
    github === undefined
      ? false
      : github.principalType === "user"
        ? github.authorization !== undefined
        : github.getToken !== undefined;
  return defineInstructions({
    content: githubInstructions(github !== undefined, github?.principalType === "user", {
      customProvider,
      delivery: github?.delivery,
      host: github?.host,
    }),
  });
});
