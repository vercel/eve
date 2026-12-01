import { sql } from "drizzle-orm";
import { check, timestamp, type AnyPgColumn } from "drizzle-orm/pg-core";

export const timestamptz = (name: string) =>
  timestamp(name, { mode: "date", precision: 3, withTimezone: true });

export const nowTimestamp = (name: string) =>
  timestamptz(name).defaultNow().notNull();

export const enumCheck = (
  name: string,
  column: AnyPgColumn,
  values: readonly string[]
) =>
  check(
    name,
    sql`${column} IN (${sql.raw(values.map((value) => `'${value}'`).join(", "))})`
  );
