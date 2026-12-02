import { e2eAgentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";

import { respondAsSupportAgent } from "./lib/mock";

export default defineAgent({
  ...e2eAgentConfig({ mock: respondAsSupportAgent }),
});
