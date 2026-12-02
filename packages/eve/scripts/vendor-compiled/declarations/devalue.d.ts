export declare function stringify(
  value: unknown,
  reducers?: Record<string, (value: unknown) => unknown>,
): string;

export declare function parse(
  serialized: string,
  revivers?: Record<string, (value: unknown) => unknown>,
): unknown;
