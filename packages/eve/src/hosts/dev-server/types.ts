import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import type { DevBootProgressReporter } from "#hosts/dev-server/boot-progress.js";

export interface StartedDevelopmentServer {
  readonly kind: "started";
  readonly appRoot: string;
  readonly url: string;
}

export interface ExistingDevelopmentServer {
  readonly kind: "existing";
  readonly appRoot: string;
  readonly url: string;
}

export type DevelopmentServerHandle = StartedDevelopmentServer | ExistingDevelopmentServer;

export interface DevelopmentServer<H extends DevelopmentServerHandle = DevelopmentServerHandle> {
  start(): Promise<H>;
  close(): Promise<void>;
}

export interface DevelopmentServerOptions {
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly existing?: "attach-if-unconfigured" | "reject";
  readonly host?: string;
  readonly onBootProgress?: DevBootProgressReporter;
  readonly output?: "stderr" | "stdout";
  readonly port?: number;
}
