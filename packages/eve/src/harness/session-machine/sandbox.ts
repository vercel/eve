import type { SessionPublication } from "#harness/types.js";
import type { SandboxStoppedData } from "#protocol/session-events/families/sandbox.js";
import { commitOf } from "./commit.js";

export function commitSandboxStoppedFact(data: SandboxStoppedData): SessionPublication {
  return commitOf([{ type: "sandbox.stopped", data }]);
}
