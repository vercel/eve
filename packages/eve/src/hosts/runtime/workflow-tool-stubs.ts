import {
  hasRegisteredToolStubVerificationReaders,
  readInProcessRun,
  readRegisteredToolStubVerification,
} from "#execution/hosts.js";

export async function readToolStubVerification(
  sessionId: string,
): Promise<
  { readonly error: string | null; readonly matchedRuleIds: readonly string[] } | undefined
> {
  if (readInProcessRun(sessionId) === undefined) {
    const registered = await readRegisteredToolStubVerification(sessionId);
    if (registered !== undefined) return registered;
    if (hasRegisteredToolStubVerificationReaders()) return undefined;
    const { getRun } = await import("#hosts/workflow/world.js");
    if (!(await getRun(sessionId).exists)) return undefined;
  }
  const { readMatchedStubRules, readStubFailure } =
    await import("#hosts/workflow/tool-stub-submission.js");
  return {
    error: (await readStubFailure(sessionId)) ?? null,
    matchedRuleIds: await readMatchedStubRules(sessionId),
  };
}
