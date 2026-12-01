/** Resolves the first row of a query, or undefined when it matched nothing. */
export function firstRow<T>(rows: PromiseLike<T[]>): Promise<T | undefined> {
  return Promise.resolve(rows).then((values) => values[0]);
}
