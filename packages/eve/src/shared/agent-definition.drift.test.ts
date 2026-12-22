import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { RETENTION_DEFAULT, RETENTION_ZERO } from "@workflow/world";
import { describe, expect, it } from "vitest";

import {
  AGENT_WORKFLOW_RETENTION_VALUES,
  AGENT_WORKFLOW_VM_VALUES,
} from "#shared/agent-definition.js";

describe("AGENT_WORKFLOW_RETENTION_VALUES drift guard", () => {
  it("matches the values @workflow/world accepts", () => {
    expect([...AGENT_WORKFLOW_RETENTION_VALUES].sort()).toEqual(
      [Number(RETENTION_ZERO), RETENTION_DEFAULT].sort(),
    );
  });
});

describe("AGENT_WORKFLOW_VM_VALUES drift guard", () => {
  it("matches the VM engines @workflow/core accepts", async () => {
    const req = createRequire(import.meta.url);
    const coreEntry = req.resolve("@workflow/core");
    const vmModeModule = (await import(
      pathToFileURL(join(dirname(coreEntry), "runtime", "vm-mode.js")).href
    )) as { readonly WORKFLOW_VMS: readonly string[] };
    expect([...AGENT_WORKFLOW_VM_VALUES].sort()).toEqual([...vmModeModule.WORKFLOW_VMS].sort());
  });
});
