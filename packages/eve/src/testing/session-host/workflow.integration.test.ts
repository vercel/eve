// @linux-only: drives on-disk Workflow World
import { describeSessionHost } from "./battery.js";
import { workflowHost } from "./host-under-test.js";

describeSessionHost("workflow", workflowHost);
