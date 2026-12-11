export interface SessionPrewarmPayload {
  readonly kind: "session-prewarm";
  readonly expectedOwnerRunId: string;
  readonly targetDeploymentId: string;
}
