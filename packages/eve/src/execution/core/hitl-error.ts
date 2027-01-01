export class HitlHandlersRequiredError extends Error {
  constructor(reason: string) {
    super(
      `HITL handlers are required for ${reason}. Use createCoreAgent() or createCoreSession(), or pass hitl: defaultHitlHandlers.`,
    );
    this.name = "HitlHandlersRequiredError";
  }
}
