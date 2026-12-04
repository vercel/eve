// @linux-only: the local world keeps its log in a SQLite file on disk
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWorld } from "#compiled/@workflow/world-local/index.js";
import { defineActorsConformanceSuite } from "#execution/actors/actors.conformance.js";
import { worldSessions } from "#execution/actors/world-sessions.js";

defineActorsConformanceSuite("world(local)", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "eve-world-actors-"));
  return worldSessions(async () => createWorld({ dataDir }), { deploymentId: "conformance" })
    .actors;
});
