import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  pgTable,
  primaryKey,
  text,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { nowTimestamp } from "./columns";

export const workspaces = pgTable("workspaces", {
  id: text("id").primaryKey(),
  createdAt: nowTimestamp("created_at"),
});

export const userProfiles = pgTable(
  "user_profiles",
  {
    workspaceId: text("workspace_id").primaryKey(),
    firstName: text("first_name"),
    lastName: text("last_name"),
    email: text("email"),
    phone: text("phone"),
    dateOfBirth: date("date_of_birth", { mode: "string" }),
    addressLine1: text("address_line_1"),
    addressLine2: text("address_line_2"),
    city: text("city"),
    region: text("region"),
    postalCode: text("postal_code"),
    countryCode: text("country_code"),
    updatedAt: nowTimestamp("updated_at"),
  },
  (table) => [
    workspaceForeignKey("user_profiles_workspace_id_fkey", table),
    check(
      "user_profiles_country_code_check",
      sql`${table.countryCode} IS NULL OR char_length(${table.countryCode}) = 2`
    ),
  ]
);

export const workspaceMemberships = pgTable(
  "workspace_memberships",
  {
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    role: text("role", { enum: ["owner"] }).notNull(),
    createdAt: nowTimestamp("created_at"),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId],
      name: "workspace_memberships_pkey",
    }),
    workspaceForeignKey("workspace_memberships_workspace_id_fkey", table),
    check("workspace_memberships_role_check", sql`${table.role} = 'owner'`),
  ]
);

export const settings = pgTable(
  "settings",
  {
    workspaceId: text("workspace_id").notNull(),
    key: text("key", { enum: ["gateway_model"] }).notNull(),
    value: text("value").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.key],
      name: "settings_pkey",
    }),
    workspaceForeignKey("settings_workspace_id_fkey", table),
    check("settings_key_check", sql`${table.key} = 'gateway_model'`),
  ]
);

export function workspaceForeignKey(
  name: string,
  table: { readonly workspaceId: AnyPgColumn }
) {
  return foreignKey({
    name,
    columns: [table.workspaceId],
    foreignColumns: [workspaces.id],
  }).onDelete("cascade");
}

export function membershipForeignKey(
  name: string,
  table: {
    readonly createdByUserId: AnyPgColumn;
    readonly workspaceId: AnyPgColumn;
  }
) {
  return foreignKey({
    name,
    columns: [table.workspaceId, table.createdByUserId],
    foreignColumns: [
      workspaceMemberships.workspaceId,
      workspaceMemberships.userId,
    ],
  }).onDelete("cascade");
}
