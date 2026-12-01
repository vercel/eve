import { createPromptCommandOutput } from "#setup/cli/index.js";
import { runVercel } from "#setup/primitives/run-vercel.js";
import { getVercelAuthStatus, type VercelAuthStatus } from "#setup/vercel-project.js";

import type { Prompter } from "../prompter.js";
import { withSpinner } from "../with-spinner.js";
import { spinnerStep } from "./recipe.js";

export type LoginFlowResult =
  | { kind: "already" }
  | { kind: "logged-in" }
  | { kind: "failed" }
  | { kind: "cli-missing" }
  | { kind: "unavailable" }
  | { kind: "cancelled" };

const LOGIN_TIMEOUT_MS = 5 * 60_000;

const STATUS_OUTCOMES: Record<
  VercelAuthStatus,
  { initial: LoginFlowResult["kind"] | "continue"; confirmed: LoginFlowResult["kind"] }
> = {
  authenticated: { initial: "already", confirmed: "logged-in" },
  "logged-out": { initial: "continue", confirmed: "failed" },
  "cli-missing": { initial: "cli-missing", confirmed: "cli-missing" },
  unavailable: { initial: "unavailable", confirmed: "unavailable" },
};

function vercelLoginUrl(text: string): string | undefined {
  return text.match(/https:\/\/vercel\.com\/oauth\/device\?[^\s]+/u)?.[0];
}

export interface LoginFlowDeps {
  getVercelAuthStatus: typeof getVercelAuthStatus;
  runVercelLogin: (input: {
    cwd: string;
    onOutput: ReturnType<typeof createPromptCommandOutput>;
    signal?: AbortSignal;
  }) => Promise<boolean>;
}

const defaultDeps: LoginFlowDeps = {
  getVercelAuthStatus,
  runVercelLogin: ({ cwd, onOutput, signal }) =>
    runVercel(["login"], {
      cwd,
      nonInteractive: true,
      onOutput,
      timeoutMs: LOGIN_TIMEOUT_MS,
      signal,
    }),
};

async function runVercelLoginWithControls(
  deps: LoginFlowDeps,
  appRoot: string,
  onOutput: ReturnType<typeof createPromptCommandOutput>,
  prompter: Prompter,
  signal: AbortSignal | undefined,
): Promise<boolean | "cancelled"> {
  if (prompter.awaitChoice === undefined) {
    return withSpinner(prompter, "Opening Vercel login in your browser…", () =>
      deps.runVercelLogin({ cwd: appRoot, onOutput, signal }),
    );
  }

  const controller = new AbortController();
  const linked = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const prompt = prompter.awaitChoice({
    status: "Logging in to Vercel…",
    context: "Complete the login in your browser",
    actions: [{ value: "cancel", label: "Cancel" }],
  });
  const work = deps.runVercelLogin({ cwd: appRoot, onOutput, signal: linked });
  try {
    const winner = await Promise.race([
      work.then((ok) => ({ via: "work" as const, ok })),
      prompt.choice.then(() => ({ via: "choice" as const })),
    ]);
    if (winner.via === "work") return winner.ok;
    controller.abort();
    await work.catch(() => {});
    return "cancelled";
  } finally {
    prompt.close();
  }
}

export async function runLoginFlow(input: {
  appRoot: string;
  prompter: Prompter;
  force?: boolean;
  allowLogin?: boolean;
  signal?: AbortSignal;
  deps?: Partial<LoginFlowDeps>;
}): Promise<LoginFlowResult> {
  const { appRoot, prompter, signal } = input;
  const deps: LoginFlowDeps = { ...defaultDeps, ...input.deps };
  const commandOutput = createPromptCommandOutput(prompter.log);
  let shownLoginUrl: string | undefined;
  const onOutput: ReturnType<typeof createPromptCommandOutput> = (line) => {
    commandOutput(line);
    const url = vercelLoginUrl(line.text);
    if (url !== undefined && url !== shownLoginUrl) {
      shownLoginUrl = url;
      prompter.log.info(`Open ${url}`);
    }
  };

  const probeAuth = (): Promise<VercelAuthStatus> =>
    spinnerStep(prompter, "Checking your Vercel login…", signal, () =>
      deps.getVercelAuthStatus(appRoot, { signal }),
    );

  const initial = STATUS_OUTCOMES[await probeAuth()].initial;
  if (initial !== "continue" && (initial !== "already" || input.force !== true)) {
    return { kind: initial };
  }

  if (input.allowLogin === false) return { kind: "failed" };

  const outcome = await runVercelLoginWithControls(deps, appRoot, onOutput, prompter, signal);
  if (outcome === "cancelled") return { kind: "cancelled" };
  if (!outcome) return { kind: "failed" };

  const confirmed = await spinnerStep(prompter, "Confirming your Vercel login…", signal, () =>
    deps.getVercelAuthStatus(appRoot, { signal }),
  );
  return { kind: STATUS_OUTCOMES[confirmed].confirmed };
}
