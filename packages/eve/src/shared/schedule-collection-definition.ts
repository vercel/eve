export const SCHEDULE_COLLECTION_DEFINITION_BRAND = Symbol.for(
  "eve:schedule-collection-definition",
);
export const SCHEDULE_COLLECTION_SOURCE = Symbol.for("eve:schedule-collection-source");

export interface ScheduleCollectionSourceIdentity {
  readonly application: string;
  readonly collection: string;
  readonly logicalPath: string;
  readonly sourceId: string;
}

/**
 * One definition object can be imported by several applications in one process, for example
 * when each bot re-exports the same collection from an installed package. The identity is
 * therefore recorded per application, and only a second identity for the same application
 * is a conflict.
 */
export function stampScheduleCollectionSource(
  value: object,
  identity: ScheduleCollectionSourceIdentity,
): void {
  let byApplication = sourcesOf(value);
  if (byApplication === undefined) {
    byApplication = new Map();
    Object.defineProperty(value, SCHEDULE_COLLECTION_SOURCE, {
      configurable: false,
      enumerable: false,
      value: byApplication,
    });
  }
  const existing = byApplication.get(identity.application);
  if (existing === undefined) {
    byApplication.set(identity.application, Object.freeze({ ...identity }));
    return;
  }
  if (
    existing.collection !== identity.collection ||
    existing.logicalPath !== identity.logicalPath ||
    existing.sourceId !== identity.sourceId
  ) {
    throw new Error("Schedule collection source identity does not match its compiled module.");
  }
}

/**
 * Reads the identity stamped for `application`. When the caller names no application, or none
 * stamped this definition under that name (a host serving another deployment's collections),
 * the sole stamped identity is returned.
 */
export function readScheduleCollectionSource(
  value: object,
  application?: string,
): ScheduleCollectionSourceIdentity | undefined {
  const byApplication = sourcesOf(value);
  if (byApplication === undefined) return undefined;
  const own = application === undefined ? undefined : byApplication.get(application);
  if (own !== undefined) return own;
  return byApplication.size === 1 ? byApplication.values().next().value : undefined;
}

function sourcesOf(value: object): Map<string, ScheduleCollectionSourceIdentity> | undefined {
  const sources = Reflect.get(value, SCHEDULE_COLLECTION_SOURCE);
  return sources instanceof Map ? sources : undefined;
}

export function isScheduleCollectionDefinition(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, SCHEDULE_COLLECTION_DEFINITION_BRAND) === true
  );
}
