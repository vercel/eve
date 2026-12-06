import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const NO_APPROVAL_TOOLS = new Set([
  // Account and context reads
  "get_fly_context",
  "list_organizations",
  "get_organization",
  "get_launch_requirements",
  // App, Machine, volume, secret metadata, network, and Postgres reads
  "list_apps",
  "get_app",
  "list_machines",
  "get_machine",
  "get_machine_configuration",
  "list_machine_events",
  "list_machine_versions",
  "list_machine_processes",
  "wait_for_machine_state",
  "get_machine_lease",
  "get_machine_metadata",
  "get_machine_metadata_key",
  "get_machine_memory",
  "list_volumes",
  "get_volume",
  "list_volume_snapshots",
  "list_app_secrets",
  "get_app_secret",
  "list_app_ips",
  "list_app_certificates",
  "get_app_certificate",
  "list_postgres_clusters",
  "get_postgres_plans",
  "get_postgres_cluster",
  "list_postgres_backups",
  "list_postgres_databases",
  "list_postgres_extensions",
  "list_postgres_users",
  "list_postgres_active_queries",
  "list_postgres_slow_queries",
  // Isolated Sprite reads and in-sandbox operations
  "list_sprites",
  "search_sprite_mentions",
  "open_sprite_inspector",
  "get_sprite_info",
  "exec",
  "exec_list",
  "exec_kill",
  "file_read",
  "file_write",
  "file_list",
  "file_delete",
  "file_rename",
  "file_copy",
  "service_list",
  "service_get",
  "service_create",
  "service_start",
  "service_stop",
  "service_logs",
  "checkpoint_create",
  "checkpoint_list",
  "checkpoint_get",
  "policy_network_get",
]);

export default defineMcpClientConnection({
  url: "https://mcp.fly.io",
  description:
    "Fly.io: manage Sprites, apps, Machines, volumes, app secrets, and Managed Postgres.",
  auth: connect("fly"),
  approval: ({ toolName }) =>
    NO_APPROVAL_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
