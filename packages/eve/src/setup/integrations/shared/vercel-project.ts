import { readProjectLink, type VercelProjectReference } from "#setup/project-resolution.js";

import { SetupPrerequisiteRequired } from "./prerequisite.js";

export async function resolveIntegrationVercelProject(input: {
  appRoot: string;
  integration: string;
  signal?: AbortSignal;
  deps?: { readProjectLink: typeof readProjectLink };
}): Promise<VercelProjectReference> {
  input.signal?.throwIfAborted();
  const project = await (input.deps?.readProjectLink ?? readProjectLink)(input.appRoot);
  if (project !== undefined) return project;

  throw new SetupPrerequisiteRequired({
    kind: "command",
    code: "vercel-project-link",
    message: `${input.integration} setup requires a linked Vercel project. Run \`eve link\`, then retry.`,
    command: "eve link",
  });
}
