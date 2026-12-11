import { cpSync } from "node:fs";

cpSync("/tmp/eve-task-setup/runbooks", "runbooks", { recursive: true });
