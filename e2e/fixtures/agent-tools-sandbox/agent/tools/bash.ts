import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { createBashTool } from "eve/internal/tools/bash";

/**
 * Bash tool exposed to the model for sandbox preparation smoke
 * test. `approval: never()` keeps the smoke test single-turn
 * and avoids tripping the HITL machinery already exercised by
 * `tool-approval.ts` / `tool-denial.ts`.
 *
 * `yieldSeconds: 10` keeps the background-promotion eval fast while leaving
 * headroom for short commands such as the 5s curl check in `open-network-policy`.
 *
 * Wrapping the framework's `bash` definition in `defineTool({...})`
 * gives the inferred default a named return type so tsc does not
 * trip the TS2883 "inferred type cannot be named" portability
 * check.
 */
export default defineTool({
  ...createBashTool({ yieldSeconds: 10 }),
  approval: never(),
});
