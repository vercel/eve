import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

mkdirSync("packages/helpdesk", { recursive: true });
cpSync("/tmp/eve-task-setup/helpdesk", "packages/helpdesk", { recursive: true });

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
pkg.workspaces = ["packages/helpdesk"];
pkg.dependencies = { ...pkg.dependencies, "@northwind/helpdesk": "^1.4.0" };
writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
writeFileSync(".env.local", "HELPDESK_TOKEN=local-helpdesk-token\n");

execFileSync("npm", ["install", "--no-audit", "--no-fund"], { stdio: "inherit" });
execFileSync("npm", ["run", "build", "--workspace", "@northwind/helpdesk"], { stdio: "inherit" });
