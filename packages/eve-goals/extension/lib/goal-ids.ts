export const MAX_OPEN_HOLDS = 16;

export function isHashedGoalSlug(slug: string | null | undefined): slug is string {
  return typeof slug === "string" && /^goal-[0-9a-f]{16}$/.test(slug);
}

export function goalMeasureTaskId(slug: string, dispatchSeq: number, head?: string): string {
  return head
    ? `goal:${slug}:measure:${dispatchSeq}:${head}`
    : `goal:${slug}:measure:${dispatchSeq}`;
}
