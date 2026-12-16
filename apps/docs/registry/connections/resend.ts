import { connect } from "@vercel/connect/eve";
import { defineMcpClientConnection } from "eve/connections";

const READ_ONLY_TOOLS = new Set([
  "get-automation",
  "get-automation-runs",
  "get-broadcast",
  "get-contact",
  "get-contact-import",
  "get-contact-property",
  "get-domain",
  "get-domain-claim",
  "get-email",
  "get-email-metrics",
  "get-inbox",
  "get-inbox-agent",
  "get-inbox-draft",
  "get-inbox-thread",
  "get-inbox-thread-email",
  "get-log",
  "get-received-email",
  "get-received-email-attachment",
  "get-segment",
  "get-sent-email-attachment",
  "get-suppression",
  "get-template",
  "get-tiptap-json-content",
  "get-topic",
  "get-usage",
  "get-webhook",
  "get-webhook-event",
  "list-api-keys",
  "list-broadcast-clicked-links",
  "list-broadcast-recipients",
  "list-broadcasts",
  "list-contact-imports",
  "list-contact-properties",
  "list-contact-segments",
  "list-contact-topics",
  "list-contacts",
  "list-domains",
  "list-emails",
  "list-inbox-drafts",
  "list-inbox-labels",
  "list-inbox-thread-emails",
  "list-inbox-threads",
  "list-inboxes",
  "list-logs",
  "list-oauth-grants",
  "list-received-email-attachments",
  "list-received-emails",
  "list-segments",
  "list-sent-email-attachments",
  "list-suppressions",
  "list-templates",
  "list-topics",
  "list-webhook-event-attempts",
  "list-webhook-events",
  "list-webhooks",
  "search-inbox-threads",
]);

export default defineMcpClientConnection({
  url: "https://mcp.resend.com/mcp",
  description:
    "Resend: send and read email, and manage domains, contacts, broadcasts, templates, inboxes, and webhooks.",
  auth: connect("resend"),

  // For a single-account Resend API key, replace the auth line above with:
  // headers: () => ({ Authorization: `Bearer ${process.env.RESEND_API_KEY}` }),

  approval: ({ toolName }) =>
    READ_ONLY_TOOLS.has(toolName.split("__").pop() ?? toolName)
      ? "not-applicable"
      : "user-approval",
});
