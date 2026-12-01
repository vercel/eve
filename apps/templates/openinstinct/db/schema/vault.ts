import { sql } from "drizzle-orm";
import { check, index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { vaultItemKinds } from "@shared/vault/schema";
import { enumCheck, nowTimestamp } from "./columns";
import { workspaceForeignKey } from "./workspaces";

export const vaultItems = pgTable(
  "vault_items",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    kind: text("kind", { enum: vaultItemKinds }).notNull(),
    label: text("label").notNull(),
    account: text("account").notNull(),
    createdAt: nowTimestamp("created_at"),
    updatedAt: nowTimestamp("updated_at"),
  },
  (table) => [
    workspaceForeignKey("vault_items_workspace_id_fkey", table),
    enumCheck("vault_items_kind_check", table.kind, vaultItemKinds),
    index("vault_items_workspace_updated_idx").on(
      table.workspaceId,
      table.updatedAt.desc().nullsFirst()
    ),
  ]
);

export const encryptedSecrets = pgTable(
  "encrypted_secrets",
  {
    workspaceId: text("workspace_id").notNull(),
    namespace: text("namespace", { enum: ["vault"] }).notNull(),
    id: text("id").notNull(),
    encryptedValue: text("encrypted_value").notNull(),
    updatedAt: nowTimestamp("updated_at"),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.namespace, table.id],
      name: "encrypted_secrets_pkey",
    }),
    workspaceForeignKey("encrypted_secrets_workspace_id_fkey", table),
    check(
      "encrypted_secrets_namespace_check",
      sql`${table.namespace} = 'vault'`
    ),
  ]
);
