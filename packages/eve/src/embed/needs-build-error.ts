export class NeedsBuildError extends Error {
  readonly reason: string;
  readonly logicalPath?: string;

  constructor(
    message: string,
    options: { readonly reason: string; readonly logicalPath?: string },
  ) {
    super(message);
    this.name = "NeedsBuildError";
    this.reason = options.reason;
    this.logicalPath = options.logicalPath;
  }
}
