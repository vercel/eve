import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("agent/lib", { recursive: true });
copyFileSync("/tmp/eve-task-setup/inventory-openapi.ts", "agent/lib/inventory-openapi.ts");
