import type { Client } from "#client/client.js";
import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { createEvalClient } from "#evals/cli/eval-client.js";
import { executeEval } from "#evals/runner/execute-eval.js";
import { resolveEvalTargetHandle } from "#evals/target.js";
import type { EveEval, EveEvalResult } from "#evals/types.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export interface InProcessEvalHarness {
  readonly client: Client;
  readonly url: string;
  run(
    evaluation: Omit<EveEval, "id"> & { readonly id?: string },
    options?: { readonly setupContext?: unknown; readonly timeoutMs?: number },
  ): Promise<EveEvalResult>;
  close(): Promise<void>;
}

export async function createInProcessEvalHarness(
  agent: SessionAgent,
): Promise<InProcessEvalHarness> {
  const previousEveDev = process.env.EVE_DEV;
  process.env.EVE_DEV = "1";
  const restoreEnv = () => {
    if (previousEveDev === undefined) delete process.env.EVE_DEV;
    else process.env.EVE_DEV = previousEveDev;
  };
  let server: Awaited<ReturnType<typeof startInProcessHttpServer>> | undefined;
  try {
    server = await startInProcessHttpServer({
      agent,
      host: "127.0.0.1",
      port: 0,
    });
    const client = await createEvalClient({ kind: "local", url: server.url });
    const target = await resolveEvalTargetHandle({
      client,
      kind: "local",
      url: server.url,
    });
    const activeServer = server;
    return {
      client,
      async close() {
        try {
          await activeServer.close();
        } finally {
          restoreEnv();
        }
      },
      async run(evaluation, options = {}) {
        const full: EveEval = {
          ...evaluation,
          id: evaluation.id ?? "in-process-eval",
        };
        return await executeEval({
          client,
          evaluation: full,
          setupContext: options.setupContext,
          target,
          timeoutMs: options.timeoutMs ?? full.timeoutMs,
        });
      },
      url: activeServer.url,
    };
  } catch (error) {
    await server?.close().catch(() => {});
    restoreEnv();
    throw error;
  }
}

export async function runEvalInMemory(
  agent: SessionAgent,
  evaluation: Omit<EveEval, "id"> & { readonly id?: string },
  options?: { readonly setupContext?: unknown; readonly timeoutMs?: number },
): Promise<EveEvalResult> {
  const harness = await createInProcessEvalHarness(agent);
  try {
    return await harness.run(evaluation, options);
  } finally {
    await harness.close();
  }
}
