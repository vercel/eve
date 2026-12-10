// @linux-only: host battery, in-process side
import { describeSessionHost } from "./battery.js";
import { inProcessHost } from "./in-process-host.js";

describeSessionHost("in-process", inProcessHost);
