import { e2eSubagentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";

import { respondAsResearcher } from "../../lib/mock";

export default defineAgent({
  description: "Researches a support topic in the product docs and reports what it finds.",
  ...e2eSubagentConfig({ mock: respondAsResearcher }),
});
