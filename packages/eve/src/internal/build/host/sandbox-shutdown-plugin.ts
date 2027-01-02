import { isEveDevEnvironment } from "#shared/dev-environment.js";
import { isVercelEnvironment } from "#shared/vercel-environment.js";

const SANDBOX_SHUTDOWN_TIMEOUT_MS = 15_000;

interface CloseableApp {
  onClose(handler: () => Promise<void>): void;
}

export function shouldInstallSandboxShutdown(env: Record<string, string | undefined>): boolean {
  if (isEveDevEnvironment()) {
    return false;
  }
  if (env.EVE_DEVELOPMENT_SANDBOX_RUN_ID !== undefined) {
    return false;
  }
  if (isVercelEnvironment(env)) {
    return false;
  }
  return true;
}

export async function runSandboxShutdown(log: (message: string) => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      log("eve: sandbox shutdown timed out; continuing exit");
      resolve();
    }, SANDBOX_SHUTDOWN_TIMEOUT_MS);
    timer.unref?.();
  });

  try {
    const { shutdownActiveSandboxConnections } =
      await import("#sandbox/runtime/active-connections.js");
    await Promise.race([shutdownActiveSandboxConnections({ log }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function installSandboxShutdown(input: {
  readonly env: Record<string, string | undefined>;
  readonly log: (message: string) => void;
  readonly app?: CloseableApp;
}): void {
  if (!shouldInstallSandboxShutdown(input.env)) {
    return;
  }
  input.app?.onClose(async () => {
    await runSandboxShutdown(input.log);
  });
}

export default function sandboxShutdownPlugin(app?: CloseableApp): void {
  installSandboxShutdown({
    env: process.env,
    log: (message) => console.error(message),
    app,
  });
}
