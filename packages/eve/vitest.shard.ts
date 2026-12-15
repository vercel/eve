import { BaseSequencer, type TestSpecification } from "vitest/node";

export function parseShard(
  raw: string | undefined,
  envName: string,
): readonly [number, number] | undefined {
  if (raw === undefined || raw === "") return undefined;
  const match = /^(\d+)\/(\d+)$/u.exec(raw.trim());
  if (match === null) throw new Error(`Invalid ${envName}: ${raw}`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid ${envName}: ${raw}`);
  }
  return [index - 1, total];
}

export function assertUniqueFiles(files: readonly string[], envName: string): void {
  const seen = new Set<string>();
  const duplicated: string[] = [];
  for (const file of files) {
    if (seen.has(file)) duplicated.push(file);
    else seen.add(file);
  }
  if (duplicated.length > 0) {
    throw new Error(
      `${envName} would run ${[...new Set(duplicated)].join(", ")} more than once. Every test file belongs to exactly one shard.`,
    );
  }
}

export function lptShardLists(
  lists: ReadonlyArray<readonly string[]>,
  shard: readonly [number, number] | undefined,
  weightOf: (file: string) => number,
  envName: string,
): string[][] {
  const flat = lists.flat();
  assertUniqueFiles(flat, envName);
  if (shard === undefined) return lists.map((files) => [...files]);
  const [slot, total] = shard;
  const loads: number[] = Array.from({ length: total }, () => 0);
  const placed = new Map<string, number>();
  const ordered = [...flat].sort((left, right) => {
    const diff = weightOf(right) - weightOf(left);
    if (diff !== 0) return diff;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const file of ordered) {
    let target = 0;
    for (let index = 1; index < total; index += 1) {
      if (loads[index]! < loads[target]!) target = index;
    }
    loads[target]! += weightOf(file);
    placed.set(file, target);
  }
  return lists.map((files) => files.filter((file) => placed.get(file) === slot));
}

export function createWeightFirstSequencer(weightOfModule: (moduleId: string) => number) {
  return class WeightFirstSequencer extends BaseSequencer {
    override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
      const sorted = await super.sort(files);
      return [...sorted].sort((left, right) => {
        return weightOfModule(right.moduleId) - weightOfModule(left.moduleId);
      });
    }
  };
}
