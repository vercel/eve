// Mirrors `agent/sandbox/sandbox.ts` and `agent/sandbox/workspace/`: each
// constant is a token (or path) the sandbox lifecycle writes so an eval can
// prove the corresponding surface actually ran. Kept in sync by hand because
// the agent tree is compiled/deployed independently of the eval tree.

/** Written by `prepare()` into the reusable environment snapshot. */
export const PREPARATION_MARKER_PATH = "/workspace/smoke-marker.txt";
export const PREPARATION_MARKER_TOKEN = "sandbox-preparation-ok-J3Q";

/** Custom CLI installed on the PATH by environment preparation. */
export const SANDBOX_CLI_NAME = "eve-greet";
export const SANDBOX_CLI_TOKEN = "eve-greet-cli-ok-R7M";

/** Written by the selector into each live session (not the template). */
export const SESSION_MARKER_PATH = "/workspace/session-marker.txt";
export const SESSION_MARKER_TOKEN = "sandbox-onsession-ok-X5T";

/** File holding the ephemeral loopback port for the ten-curl concurrency barrier server. */
export const FANOUT_BARRIER_PORT_PATH = "/workspace/eve-fanout-server.port";

/** Mounted from `agent/sandbox/workspace/seed-data.txt` at session start. */
export const WORKSPACE_SEED_PATH = "/workspace/seed-data.txt";
export const WORKSPACE_SEED_TOKEN = "sandbox-workspace-seed-ok-Z9W";
