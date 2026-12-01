import { describe, expect, it, vi } from "vitest";

import { createFakePrompter } from "#internal/testing/fake-prompter.js";

import { interactiveAsker } from "../ask.js";
import type { ProjectResolution } from "../project-resolution.js";
import type {
  EditableSelectOptions,
  EditableSelectResult,
  Prompter,
  PrompterValue,
  SingleSelectOptions,
} from "../prompter.js";
import { createDefaultSetupState, type ConnectionPlan, type SetupState } from "../state.js";
import type { OutputSink } from "../step.js";
import { runInteractive } from "../runner.js";
import {
  resolveProvisioning,
  type ResolveProvisioningDeps,
  type ResolveProvisioningOptions,
} from "./resolve-provisioning.js";

const silentSink: OutputSink = { write: () => {} };

function fakeDeps(): ResolveProvisioningDeps {
  return {
    requireAuth: vi.fn(async () => {}),
    isVercelAuthenticated: vi.fn(async () => true),
    detectProjectResolution: vi.fn(async (): Promise<ProjectResolution> => ({
      kind: "unresolved",
    })),
    pathExists: vi.fn(async () => true),
    validateTeam: vi.fn(async () => {}),
    resolveTeam: vi.fn(async () => "team"),
    pickTeam: vi.fn(async () => "team"),
    pickProject: vi.fn(async () => ({
      kind: "existing" as const,
      project: { projectId: "prj_existing", projectName: "existing-project" },
      team: "team",
    })),
    pickNewProjectName: vi.fn(async (_prompter, _parent, _team, project: string) => project),
    assertNewProjectNameAvailable: vi.fn(async () => {}),
    resolveProjectByNameOrId: vi.fn(async () => ({
      projectId: "prj_existing",
      projectName: "existing-project",
    })),
  };
}

function unexpectedPrompt(): never {
  throw new Error("Unexpected prompt in a resolve-provisioning test.");
}

function createPrompter(
  options: { selectValues?: PrompterValue[]; passwordValue?: string } = {},
): Prompter {
  const selectValues = [...(options.selectValues ?? [])];
  return createFakePrompter({
    password: () => options.passwordValue ?? unexpectedPrompt(),
    single: () => selectValues.shift() ?? unexpectedPrompt(),
  }).prompter;
}

function stateWithAgentName(agentName: string): SetupState {
  return { ...createDefaultSetupState(), agentName };
}

function connectPlan(slug: string): ConnectionPlan {
  return {
    slug,
    protocol: "mcp",
    entry: { slug, auth: { kind: "connect", connector: slug } } as ConnectionPlan["entry"],
    provision: { kind: "connect", service: `mcp.${slug}.app` },
  };
}

function makeBox(
  options: Omit<ResolveProvisioningOptions, "asker">,
): ReturnType<typeof resolveProvisioning> {
  return resolveProvisioning({
    ...options,
    asker: interactiveAsker(options.prompter),
  });
}

describe("resolveProvisioning box", () => {
  it("keeps the create-or-link question for onboarding and uses the replacement name", async () => {
    const deps = fakeDeps();
    deps.pickNewProjectName = vi.fn(async () => "my-agent-2");
    const answers: PrompterValue[] = ["vercel", "new"];
    const { prompter, selectMessages } = createFakePrompter({
      single: () => answers.shift() ?? unexpectedPrompt(),
    });
    const box = makeBox({ prompter, targetDirectory: "/tmp/parent", deps });

    const result = await runInteractive([box], stateWithAgentName("my-agent"), silentSink);

    expect(result.kind).toBe("done");
    if (result.kind !== "done") return;
    expect(result.state.vercelProject).toEqual({
      kind: "new",
      project: "my-agent-2",
      team: "team",
    });
    expect(selectMessages).toEqual(["Where should your agent run?", "Vercel project"]);
    expect(deps.pickNewProjectName).toHaveBeenCalledWith(
      expect.anything(),
      "/tmp/parent",
      "team",
      "my-agent",
      { signal: undefined },
    );
  });

  it("checks an inline-edited project name instead of the directory default", async () => {
    const deps = fakeDeps();
    const prompter = createPrompter({ selectValues: ["vercel"] });
    prompter.selectEditable = async <T extends PrompterValue>(
      opts: EditableSelectOptions<T>,
    ): Promise<EditableSelectResult<T>> => ({
      kind: "edited",
      value: opts.editable.value,
      text: "custom-project",
    });
    const box = makeBox({ prompter, targetDirectory: "/tmp/parent", deps });

    const result = await runInteractive([box], stateWithAgentName("my-agent"), silentSink);

    expect(result.kind).toBe("done");
    if (result.kind !== "done") return;
    expect(result.state.vercelProject).toEqual({
      kind: "new",
      project: "custom-project",
      team: "team",
    });
    expect(deps.pickNewProjectName).toHaveBeenCalledWith(
      expect.anything(),
      "/tmp/parent",
      "team",
      "custom-project",
      { signal: undefined },
    );
  });

  it("plans a new project when the Q3 link branch returns a typed-in name", async () => {
    const deps = fakeDeps();
    deps.pickProject = vi.fn(async () => ({
      kind: "new" as const,
      project: "typed-agent",
      team: "team",
    }));
    const box = makeBox({
      prompter: createPrompter({ selectValues: ["vercel", "link"] }),
      targetDirectory: "/tmp/parent",
      deps,
    });

    const result = await runInteractive([box], stateWithAgentName("my-agent"), silentSink);

    expect(result.kind).toBe("done");
    if (result.kind !== "done") return;
    expect(result.state.vercelProject).toEqual({
      kind: "new",
      project: "typed-agent",
      team: "team",
    });
  });

  it("records the local API-key branch from the Q3 prompt", async () => {
    const box = makeBox({
      prompter: createPrompter({ selectValues: ["local", "api-key"], passwordValue: "sk-test" }),
      targetDirectory: "/tmp/parent",
      deps: fakeDeps(),
    });

    const result = await runInteractive([box], stateWithAgentName("my-agent"), silentSink);

    expect(result.kind).toBe("done");
    if (result.kind !== "done") return;
    expect(result.state.vercelProject).toEqual({ kind: "none" });
    expect(result.state.aiGateway).toEqual({ kind: "byok", apiGatewayKey: "sk-test" });
    expect(result.state.modelWiring).toBe("gateway");
  });

  it("records the wire-your-own-provider branch as self model wiring", async () => {
    const box = makeBox({
      prompter: createPrompter({ selectValues: ["local", "local"] }),
      targetDirectory: "/tmp/parent",
      deps: fakeDeps(),
    });

    const result = await runInteractive([box], stateWithAgentName("my-agent"), silentSink);

    expect(result.kind).toBe("done");
    if (result.kind !== "done") return;
    expect(result.state.aiGateway).toEqual({ kind: "byop" });
    expect(result.state.modelWiring).toBe("self");
  });

  it("adopts a detected on-disk link with a logged-in CLI, asking nothing", async () => {
    const deps = fakeDeps();
    deps.detectProjectResolution = vi.fn(async (): Promise<ProjectResolution> => ({
      kind: "linked",
      projectId: "prj_demo",
    }));
    const prompter = createPrompter();
    const box = makeBox({ prompter, targetDirectory: "/tmp/parent", deps });
    const state: SetupState = {
      ...stateWithAgentName("my-agent"),
      projectPath: { kind: "resolved", inPlace: true, path: "/tmp/parent/app" },
    };

    const result = await runInteractive([box], state, silentSink);

    expect(result.kind).toBe("done");
    if (result.kind !== "done") return;
    expect(result.state.project).toEqual({ kind: "linked", projectId: "prj_demo" });
    expect(result.state.vercelProject).toEqual({ kind: "none" });
    expect(result.state.aiGateway).toEqual({ kind: "inherit" });
    expect(result.state.modelWiring).toBe("gateway");
    expect(deps.pickTeam).not.toHaveBeenCalled();
    expect(deps.requireAuth).not.toHaveBeenCalled();
    expect(prompter.log.info).toHaveBeenCalledWith(
      expect.stringContaining("already linked to a Vercel project"),
    );
  });

  it("asks the question tree when the linked directory has no CLI login", async () => {
    const deps = fakeDeps();
    deps.detectProjectResolution = vi.fn(async (): Promise<ProjectResolution> => ({
      kind: "linked",
      projectId: "prj_demo",
    }));
    deps.isVercelAuthenticated = vi.fn(async () => false);
    const box = makeBox({
      prompter: createPrompter({ selectValues: ["vercel", "new"] }),
      targetDirectory: "/tmp/parent",
      deps,
    });
    const state: SetupState = {
      ...stateWithAgentName("my-agent"),
      projectPath: { kind: "resolved", inPlace: true, path: "/tmp/parent/app" },
    };

    const result = await runInteractive([box], state, silentSink);

    expect(result.kind).toBe("done");
    if (result.kind !== "done") return;
    expect(result.state.vercelProject).toEqual({ kind: "new", project: "my-agent", team: "team" });
    expect(deps.requireAuth).toHaveBeenCalled();
  });

  it("resolves to Vercel without asking when a Connect-backed connection was selected", async () => {
    const deps = fakeDeps();
    const prompter = createPrompter({ selectValues: ["new"] });
    const box = makeBox({ prompter, targetDirectory: "/tmp/parent", deps });
    const state: SetupState = {
      ...stateWithAgentName("my-agent"),
      connectionSelection: [connectPlan("linear")],
    };

    const result = await runInteractive([box], state, silentSink);

    expect(result.kind).toBe("done");
    if (result.kind !== "done") return;
    expect(result.state.vercelProject).toEqual({ kind: "new", project: "my-agent", team: "team" });
    expect(prompter.log.info).toHaveBeenCalledWith(
      "linear authenticates through Vercel Connect, so your agent will run on Vercel.",
    );
  });

  it("derives the provider key hint from the model picked earlier", async () => {
    const asked: SingleSelectOptions<PrompterValue>[] = [];
    const selectValues: PrompterValue[] = ["local", "local"];
    const prompter = createFakePrompter({
      single: (opts) => {
        asked.push(opts);
        return selectValues.shift() ?? unexpectedPrompt();
      },
    }).prompter;
    const box = makeBox({ prompter, targetDirectory: "/tmp/parent", deps: fakeDeps() });
    const state: SetupState = { ...stateWithAgentName("my-agent"), modelId: "openai/gpt-5.5" };

    const result = await runInteractive([box], state, silentSink);

    expect(result.kind).toBe("done");
    if (result.kind !== "done") return;
    expect(result.state.modelWiring).toBe("self");
    const credential = asked.find((opts) => /reach the model/.test(opts.message));
    const provider = credential?.options.find((option) =>
      /provider API key/.test(option.label ?? ""),
    );
    expect(provider?.hint).toBe("OPENAI_API_KEY");
  });
});
