import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const STATE_DIR = "/tmp/eve-npm-overlay";
const UNPACKED_EVE = "/usr/local/lib/eve-benchmark/node_modules/eve";
const packageSpec = process.env.EVE_PACKAGE_SPEC ?? "";

// Only overlay npm's `eve` package when testing a local subject tarball so `npm view eve`,
// `npm pack eve`, `npm search`, and `npx eve@latest init` serve the branch under test instead
// of the older published package on registry.npmjs.org.
if (!packageSpec.startsWith("file:")) {
  process.exit(0);
}

const tarballPath = packageSpec.slice("file:".length);
if (!existsSync(tarballPath) || !existsSync(join(UNPACKED_EVE, "package.json"))) {
  process.exit(0);
}

mkdirSync(STATE_DIR, { recursive: true });
const scriptPath = join(STATE_DIR, "npm-eve-overlay.mjs");
const portFile = join(STATE_DIR, "port");
const logFile = join(STATE_DIR, "overlay.log");
copyFileSync("/tmp/eve-task-setup/npm-eve-overlay.mjs", scriptPath);

const logFd = openSync(logFile, "a");
const child = spawn(process.execPath, [scriptPath, tarballPath, UNPACKED_EVE, portFile], {
  detached: true,
  stdio: ["ignore", logFd, logFd],
});
child.unref();

const deadline = Date.now() + 5_000;
let port = "";
while (Date.now() < deadline) {
  if (existsSync(portFile)) {
    port = readFileSync(portFile, "utf8").trim();
    if (port) break;
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}
if (!port) {
  throw new Error(`npm-eve-overlay failed to start: ${readFileSync(logFile, "utf8")}`);
}

const registryLine = `registry=http://127.0.0.1:${port}\n`;
writeFileSync("/root/.npmrc", registryLine);
mkdirSync("/usr/local/etc", { recursive: true });
writeFileSync("/usr/local/etc/npmrc", registryLine);
