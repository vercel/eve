import { join } from "node:path";

import type { DevelopmentCliOptions } from "#cli/dev/command-options.js";
import { loadDevelopmentEnvironmentFiles } from "#cli/dev/environment.js";
import { NeedsBuildError } from "#embed/needs-build-error.js";
import { createSession, type EmbeddedSession } from "#embed/session.js";
import { watchAgent, type WatchAgentReloadEvent, type WatchedAgent } from "#embed/watch-agent.js";
import { codeSandbox } from "#runtime/sandbox/code-sandbox.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import type { SessionHandle } from "#shared/session.js";

export interface InProcessDevHandle {
  readonly watched: WatchedAgent;
  createSession(): Promise<SessionHandle>;
  close(): Promise<void>;
}

export interface StartInProcessDevOptions {
  readonly appRoot: string;
  readonly agentRoot?: string;
  readonly onReload?: (event: WatchAgentReloadEvent) => void;
  readonly onNeedsBuild?: (error: NeedsBuildError, changedPath?: string) => void;
  readonly onError?: (error: unknown, changedPath?: string) => void;
}

export function canTryInProcessDev(input: {
  readonly mode: "tui" | "headless";
  readonly options: DevelopmentCliOptions;
}): boolean {
  if (process.env.EVE_DEV_IN_PROCESS !== "1") return false;
  if (process.env.EVE_DEV_SERVER === "1") return false;
  if (input.mode !== "tui") return false;
  if (input.options.port !== undefined || input.options.host !== undefined) return false;
  if (input.options.url !== undefined) return false;
  if (input.options.resume === true || input.options.onboard === true) return false;
  return true;
}

export async function startInProcessDev(
  options: StartInProcessDevOptions,
): Promise<InProcessDevHandle> {
  await loadDevelopmentEnvironmentFiles(options.appRoot);
  const agentRoot = options.agentRoot ?? join(options.appRoot, "agent");
  const sandbox = codeSandbox(HostSandbox.environment({ cwd: options.appRoot }), {
    appRoot: options.appRoot,
  });
  const watched = await watchAgent(agentRoot, {
    appRoot: options.appRoot,
    onError: options.onError,
    onNeedsBuild: options.onNeedsBuild,
    onReload: options.onReload,
    sandbox,
  });
  const sessions = new Set<EmbeddedSession>();
  return {
    watched,
    async createSession(): Promise<SessionHandle> {
      const session = await createSession(watched.agent);
      sessions.add(session);
      return session;
    },
    async close(): Promise<void> {
      const open = [...sessions];
      sessions.clear();
      await Promise.allSettled(open.map((session) => session.close()));
      await watched.close();
    },
  };
}
