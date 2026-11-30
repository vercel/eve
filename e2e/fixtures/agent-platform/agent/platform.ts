import { experimental_definePlatform } from "eve/platform";

import { PLATFORM_NOTE } from "./constants.js";
import { platformDocuments } from "./lib/platform-documents.js";

export default experimental_definePlatform({
  async runtime() {
    return {
      deployment: { environment: "development" },
      documents: platformDocuments(PLATFORM_NOTE),
    };
  },
});
