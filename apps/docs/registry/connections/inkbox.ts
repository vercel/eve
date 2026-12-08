import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const NO_APPROVAL_TOOLS = new Set([
  // Read-only
  "inkbox_identity_get",
  "inkbox_channel_status_get",
  "inkbox_hosted_agent_config_get",
  "inkbox_emails_list",
  "inkbox_email_get",
  "inkbox_email_attachment_get",
  "inkbox_conversations_list",
  "inkbox_conversation_get",
  "inkbox_calls_list",
  "inkbox_call_get",
  "inkbox_call_settings_get",
  "inkbox_contacts_list",
  "inkbox_contact_get",
  "inkbox_contact_memories_list",
  "inkbox_contact_correspondence_list",
  "inkbox_contact_rules_list",
  "inkbox_phone_contact_rule_preflight",
  "inkbox_notes_list",
  "inkbox_note_get",
  "inkbox_sms_onboarding_get",
  "inkbox_sms_consent_get",
  "inkbox_imessage_onboarding_get",
  "inkbox_whatsapp_onboarding_get",
  "inkbox_slack_connections_list",
  "inkbox_slack_channels_list",
  "inkbox_slack_conversation_members_list",
  "inkbox_slack_messages_search",
  "inkbox_slack_message_get",
  "inkbox_slack_users_list",
  "inkbox_slack_user_get",
  "inkbox_slack_file_get",
  "inkbox_a2a_agents_list",
  "inkbox_a2a_tasks_list",
  "inkbox_a2a_task_get",
  // The agent's own bookkeeping
  "inkbox_conversation_mark_read",
  "inkbox_email_flags_update",
  "inkbox_thread_folder_update",
  "inkbox_media_stage",
  "inkbox_email_attachment_upload",
  "inkbox_note_create",
]);

export default defineMcpClientConnection({
  url: "https://inkbox.ai/mcp/vercel",
  description:
    "Inkbox: the agent's own email inbox, phone number, SMS, iMessage, WhatsApp, calls, contacts, and notes.",
  auth: connect("inkbox"),

  // For a single identity with an Inkbox API key, replace the auth line above with:
  // headers: () => ({ "X-API-Key": process.env.INKBOX_API_KEY! }),

  approval: ({ toolName }) =>
    NO_APPROVAL_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
