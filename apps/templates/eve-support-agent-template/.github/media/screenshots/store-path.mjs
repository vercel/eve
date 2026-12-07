import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where the screenshot server keeps its demo store, outside the template. */
export const STORE_PATH = join(tmpdir(), "eve-support-agent-template-screenshots", "store.json");
