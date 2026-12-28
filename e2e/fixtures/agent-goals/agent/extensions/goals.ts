import { tmpdir } from "node:os";
import { join } from "node:path";
import goals from "@eve/goals";

export default goals({
  dir: join(tmpdir(), "eve-e2e-agent-goals"),
});
