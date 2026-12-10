import { loadDevelopmentEnvironmentFiles } from "#cli/dev/environment.js";
import type { AgentInfoResult, Client } from "#client/index.js";
import { probeAgentInfo } from "#services/dev-client/agent-info-probe.js";
import type { detectProjectIdentity } from "#setup/project-resolution.js";
import { getVercelAuthStatus, type VercelAuthStatus } from "#setup/vercel-project.js";
import type { ModelAccessChange } from "#shared/model-connection.js";

import type { AgentTUIAgentHeader, AgentTUIRenderer, PromptCommandOutcome } from "../contracts.js";
import type { RemoteConnectionController } from "./remote-connection.js";
import {
  BOOT_DETECTIONS,
  CLI_MISSING_SETUP_ISSUE,
  detectSetupIssues,
  formatSetupIssuesLine,
  LOGIN_SETUP_ISSUE,
  normalizeLocalModelEndpoint,
  orderedSetupIssues,
  type BootDetection,
  type BootDetectionContext,
  type SetupIssue,
} from "../setup/setup-issues.js";
import {
  createVercelStatusTracker,
  type VercelStatusTracker,
  type VercelStatusTrackerOptions,
} from "./vercel-status.js";

function authIssueForStatus(status: VercelAuthStatus): SetupIssue | undefined {
  if (status === "logged-out") return LOGIN_SETUP_ISSUE;
  if (status === "cli-missing") return CLI_MISSING_SETUP_ISSUE;
  return undefined;
}

export interface EnvironmentMonitorOptions {
  readonly appRoot?: string;
  readonly client?: Client;
  readonly name: string;
  readonly serverUrl?: string;
  readonly renderer: AgentTUIRenderer;
  readonly remoteConnection?: RemoteConnectionController;
  readonly readAgentInfoOverride?: () => Promise<AgentInfoResult | undefined>;
  readonly bootDetections?: readonly BootDetection[];
  readonly detectProjectIdentity?: typeof detectProjectIdentity;
  readonly getVercelAuthStatus?: typeof getVercelAuthStatus;
  readonly isDisposed: () => boolean;
  readonly isStartupActive: () => boolean;
}

export class EnvironmentMonitor {
  readonly #appRoot?: string;
  readonly #client?: Client;
  readonly #name: string;
  readonly #serverUrl?: string;
  readonly #renderer: AgentTUIRenderer;
  readonly #remoteConnection?: RemoteConnectionController;
  readonly #readAgentInfoOverride?: () => Promise<AgentInfoResult | undefined>;
  readonly #bootDetections: readonly BootDetection[];
  readonly #getVercelAuthStatus: typeof getVercelAuthStatus;
  readonly #isDisposed: () => boolean;
  readonly #isStartupActive: () => boolean;
  readonly #vercelStatus?: VercelStatusTracker;

  readonly #authProbeAbort = new AbortController();
  #authHintStale = false;
  #setupAttentionRevision = 0;
  #agentInfoRevision = 0;
  #bootIssues: SetupIssue[] = [];
  #authIssue: SetupIssue | undefined;
  #agentInfo?: AgentInfoResult;

  constructor(options: EnvironmentMonitorOptions) {
    this.#appRoot = options.appRoot;
    this.#client = options.client;
    this.#name = options.name;
    this.#serverUrl = options.serverUrl;
    this.#renderer = options.renderer;
    this.#remoteConnection = options.remoteConnection;
    this.#readAgentInfoOverride = options.readAgentInfoOverride;
    this.#bootDetections = options.bootDetections ?? BOOT_DETECTIONS;
    this.#getVercelAuthStatus = options.getVercelAuthStatus ?? getVercelAuthStatus;
    this.#isDisposed = options.isDisposed;
    this.#isStartupActive = options.isStartupActive;

    if (options.appRoot !== undefined) {
      const trackerOptions: VercelStatusTrackerOptions = {
        appRoot: options.appRoot,
        onChange: (snapshot) => this.#renderer.setVercelStatus?.(snapshot),
      };
      if (options.detectProjectIdentity !== undefined) {
        trackerOptions.detectIdentity = options.detectProjectIdentity;
      }
      this.#vercelStatus = createVercelStatusTracker(trackerOptions);
    }
  }

  get agentInfo(): AgentInfoResult | undefined {
    return this.#agentInfo;
  }

  refreshIdentity(): void {
    this.#vercelStatus?.refreshIdentity();
  }

  replaceAgentInfo(info: AgentInfoResult | undefined): AgentInfoResult | undefined {
    const headerInfo =
      this.#appRoot === undefined ? info : normalizeLocalModelEndpoint(info, process.env);
    this.#agentInfo = headerInfo;
    if (this.#isStartupActive()) return headerInfo;

    const header: AgentTUIAgentHeader = {
      name: this.#name,
      serverUrl: this.#serverUrl ?? "",
      localDevelopment: this.#appRoot !== undefined,
    };
    if (headerInfo !== undefined) header.info = headerInfo;
    this.#renderer.renderAgentHeader?.(header);
    return headerInfo;
  }

  refreshHeaderFromRemoteConnection(): void {
    if (this.#isStartupActive()) return;
    const connection = this.#remoteConnection?.current().connection;
    if (connection?.state !== "ready" || connection.info === this.#agentInfo) return;
    this.#agentInfo = connection.info;
    if (this.#serverUrl === undefined) return;
    this.#renderer.renderAgentHeader?.({
      info: connection.info,
      name: this.#name,
      serverUrl: this.#serverUrl,
    });
  }

  async readAgentInfo(): Promise<AgentInfoResult | undefined> {
    if (this.#readAgentInfoOverride !== undefined) {
      return await this.#readAgentInfoOverride();
    }
    if (this.#client === undefined) return undefined;
    const probe = await probeAgentInfo({ client: this.#client });
    return probe.kind === "ready" ? probe.info : undefined;
  }

  async renderSetupIssues(info: AgentInfoResult | undefined): Promise<void> {
    if (this.#appRoot === undefined) return;
    const context: BootDetectionContext = {
      appRoot: this.#appRoot,
      env: process.env,
    };
    if (info !== undefined) context.info = info;
    this.#bootIssues = await detectSetupIssues(context, this.#bootDetections);
    if (this.#renderer.renderSetupWarning === undefined) return;
    this.paintSetupAttention();
    void this.#probeAuthIssue();
  }

  paintSetupAttention(): void {
    if (this.#isStartupActive()) return;
    const issues = orderedSetupIssues(this.#bootIssues, this.#authIssue);
    if (issues.length > 0) {
      this.#renderer.renderSetupWarning?.(formatSetupIssuesLine(issues));
    } else {
      this.#renderer.clearSetupWarning?.();
    }
  }

  async applyCommandEffect(effect: PromptCommandOutcome["effect"]): Promise<void> {
    if (effect?.kind === "model-access-changed") {
      this.#vercelStatus?.applyEffect({ kind: "refresh-identity" });
      this.#authHintStale = true;
      await this.#refreshModelAccess(effect);
      return;
    }
    if (effect === undefined) return;

    this.#vercelStatus?.applyEffect(effect);
    this.#authHintStale = true;
    void this.#refreshSetupAttention(this.#agentInfo);
  }

  dispose(): void {
    this.#authProbeAbort.abort();
    this.#vercelStatus?.dispose();
  }

  async #probeAuthIssue(): Promise<void> {
    const appRoot = this.#appRoot;
    if (appRoot === undefined || process.env.EVE_MODEL_CONNECTION !== "ai-gateway-project") return;
    let status: VercelAuthStatus;
    try {
      status = await this.#getVercelAuthStatus(appRoot, { signal: this.#authProbeAbort.signal });
    } catch {
      return;
    }
    if (this.#isDisposed() || this.#authHintStale) return;
    this.#authIssue = authIssueForStatus(status);
    this.paintSetupAttention();
  }

  async #refreshSetupAttention(info: AgentInfoResult | undefined): Promise<void> {
    const appRoot = this.#appRoot;
    if (appRoot === undefined || this.#renderer.renderSetupWarning === undefined) return;
    const revision = ++this.#setupAttentionRevision;
    const context: BootDetectionContext = { appRoot, env: process.env };
    if (info !== undefined) context.info = info;
    try {
      const [issues, auth] = await Promise.all([
        detectSetupIssues(context, this.#bootDetections),
        process.env.EVE_MODEL_CONNECTION === "ai-gateway-project"
          ? this.#getVercelAuthStatus(appRoot, { signal: this.#authProbeAbort.signal })
          : undefined,
      ]);
      if (this.#isDisposed() || revision !== this.#setupAttentionRevision) return;
      this.#bootIssues = issues;
      this.#authIssue = auth === undefined ? undefined : authIssueForStatus(auth);
      this.paintSetupAttention();
    } catch {
      return;
    }
  }

  async #refreshModelAccess(effect: ModelAccessChange): Promise<void> {
    const appRoot = this.#appRoot;
    if (appRoot === undefined) return;
    ++this.#agentInfoRevision;
    ++this.#setupAttentionRevision;
    await loadDevelopmentEnvironmentFiles(appRoot);
    if (effect.model && this.#agentInfo) {
      this.replaceAgentInfo({
        ...this.#agentInfo,
        agent: {
          ...this.#agentInfo.agent,
          model: { ...this.#agentInfo.agent.model, ...effect.model },
        },
      });
    } else {
      this.replaceAgentInfo(this.#agentInfo);
    }
    this.#bootIssues = [];
    this.#authIssue = undefined;
    this.paintSetupAttention();
    void this.#refreshAgentInfo();
  }

  async #refreshAgentInfo(): Promise<void> {
    const revision = ++this.#agentInfoRevision;
    const nextInfo = await this.readAgentInfo();
    if (this.#isDisposed() || revision !== this.#agentInfoRevision || nextInfo === undefined)
      return;
    this.replaceAgentInfo(nextInfo);
    void this.#refreshSetupAttention(this.#agentInfo);
  }
}
