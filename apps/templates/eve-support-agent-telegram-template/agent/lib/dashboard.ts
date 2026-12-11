export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Fieldmade Support Ops — eve demo</title>
    <style>
      :root {
        --bg: #fafafa;
        --surface: #ffffff;
        --surface-muted: #f4f4f5;
        --border: #e4e4e7;
        --text: #09090b;
        --muted: #71717a;
        --accent: #18181b;
        --accent-text: #ffffff;
        --green-bg: #ecfdf5;
        --green-text: #047857;
        --amber-bg: #fffbeb;
        --amber-text: #b45309;
        --blue-bg: #eff6ff;
        --blue-text: #1d4ed8;
        --red-bg: #fef2f2;
        --red-text: #b91c1c;
        --toggle-off: #d4d4d8;
        --toggle-on: #10b981;
        --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #09090b;
          --surface: #111114;
          --surface-muted: #18181b;
          --border: #27272a;
          --text: #fafafa;
          --muted: #a1a1aa;
          --accent: #fafafa;
          --accent-text: #09090b;
          --green-bg: #052e16;
          --green-text: #6ee7b7;
          --amber-bg: #451a03;
          --amber-text: #fcd34d;
          --blue-bg: #172554;
          --blue-text: #93c5fd;
          --red-bg: #450a0a;
          --red-text: #fca5a5;
          --toggle-off: #3f3f46;
          --toggle-on: #34d399;
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: var(--sans);
        background: var(--bg);
        color: var(--text);
        line-height: 1.45;
      }
      .wrap {
        max-width: 1320px;
        margin: 0 auto;
        padding: 24px 24px 64px;
      }
      header {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        align-items: center;
        justify-content: space-between;
        padding-bottom: 16px;
        border-bottom: 1px solid var(--border);
        margin-bottom: 22px;
      }
      h1 {
        font-size: 19px;
        font-weight: 600;
        margin: 0;
        letter-spacing: -0.02em;
      }
      .subtitle {
        font-size: 13px;
        color: var(--muted);
        margin: 3px 0 0;
      }
      .header-actions {
        display: flex;
        gap: 8px;
        align-items: center;
      }
      section {
        margin-bottom: 28px;
      }
      h2 {
        font-size: 14px;
        font-weight: 600;
        margin: 0 0 10px;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .table-card {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 10px;
        overflow-x: auto;
      }
      table {
        width: 100%;
        border-collapse: collapse;
        font-size: 12.5px;
      }
      th {
        text-align: left;
        font-size: 11px;
        font-weight: 600;
        color: var(--muted);
        padding: 10px 12px;
        border-bottom: 1px solid var(--border);
        white-space: nowrap;
        vertical-align: bottom;
        line-height: 1.3;
      }
      th.wrap-2 {
        white-space: normal;
        width: 72px;
        text-align: center;
      }
      td.center {
        text-align: center;
      }
      td {
        padding: 11px 12px;
        border-bottom: 1px solid var(--border);
        vertical-align: top;
      }
      tbody tr:last-child td {
        border-bottom: none;
      }
      tbody tr.clickable-row {
        cursor: pointer;
        transition: background 0.1s ease;
      }
      tbody tr.clickable-row:hover {
        background: var(--surface-muted);
      }
      .cell-sub {
        font-size: 11.5px;
        color: var(--muted);
        margin-top: 2px;
      }
      .nowrap {
        white-space: nowrap;
      }
      .yn {
        font-size: 12px;
        font-weight: 500;
        color: var(--muted);
      }
      .yn.yes {
        color: var(--green-text);
      }
      .status-select {
        font: inherit;
        font-size: 11.5px;
        font-weight: 500;
        padding: 3px 8px;
        border-radius: 999px;
        border: 1px solid transparent;
        cursor: pointer;
        appearance: auto;
      }
      .status-select.processing { background: var(--amber-bg); color: var(--amber-text); }
      .status-select.in_transit { background: var(--blue-bg); color: var(--blue-text); }
      .status-select.delayed { background: var(--amber-bg); color: var(--amber-text); }
      .status-select.delivered { background: var(--green-bg); color: var(--green-text); }
      .status-select.cancelled { background: var(--red-bg); color: var(--red-text); }
      .status-select:disabled { opacity: 0.6; cursor: wait; }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font-size: 11px;
        font-weight: 500;
        padding: 2px 8px;
        border-radius: 999px;
        border: 1px solid var(--border);
        background: var(--surface);
        color: var(--muted);
      }
      .pill.delivered, .pill.resolved, .pill.credit {
        background: var(--green-bg);
        color: var(--green-text);
        border-color: transparent;
      }
      .pill.open { background: var(--amber-bg); color: var(--amber-text); border-color: transparent; }
      .pill.replied { background: var(--blue-bg); color: var(--blue-text); border-color: transparent; }
      .support-stack {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        align-items: center;
      }
      .support-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        font-weight: 500;
        padding: 2px 8px;
        border-radius: 999px;
        border: none;
        cursor: pointer;
        background: var(--surface-muted);
        color: var(--text);
      }
      .support-chip.chat {
        background: var(--blue-bg);
        color: var(--blue-text);
      }
      .support-chip.open {
        font-family: var(--mono);
        font-weight: 600;
        background: var(--amber-bg);
        color: var(--amber-text);
      }
      .support-chip.replied {
        font-family: var(--mono);
        font-weight: 600;
        background: var(--blue-bg);
        color: var(--blue-text);
      }
      .support-chip.resolved {
        font-family: var(--mono);
        font-weight: 600;
        background: var(--green-bg);
        color: var(--green-text);
      }
      .support-chip:hover { opacity: 0.85; }
      button {
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        padding: 5px 10px;
        border-radius: 6px;
        border: 1px solid var(--border);
        background: var(--surface);
        color: var(--text);
        cursor: pointer;
      }
      button:not(.primary):not(.icon-btn):not(.support-chip):hover:not(:disabled) {
        background: var(--surface-muted);
      }
      button.primary {
        background: var(--accent);
        color: var(--accent-text);
        border-color: var(--accent);
      }
      button.primary:hover:not(:disabled) {
        background: var(--accent);
        color: var(--accent-text);
        opacity: 0.82;
      }
      button:disabled { opacity: 0.5; cursor: not-allowed; }
      .row {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        align-items: center;
      }
      .order-id {
        font-family: var(--mono);
        font-weight: 600;
        font-size: 12.5px;
      }
      .meta {
        font-size: 12px;
        color: var(--muted);
      }
      .mono { font-family: var(--mono); font-size: 12px; }
      .empty {
        padding: 24px 16px;
        text-align: center;
        color: var(--muted);
        font-size: 13px;
        background: var(--surface);
        border: 1px dashed var(--border);
        border-radius: 10px;
      }
      .toggle-wrap {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        font-size: 11.5px;
        color: var(--muted);
        user-select: none;
        cursor: pointer;
      }
      .toggle {
        position: relative;
        width: 34px;
        height: 19px;
        display: inline-block;
      }
      .toggle input {
        opacity: 0;
        width: 0;
        height: 0;
        position: absolute;
      }
      .toggle-track {
        position: absolute;
        inset: 0;
        border-radius: 999px;
        background: var(--toggle-off);
        transition: background 0.15s ease;
      }
      .toggle-track::before {
        content: "";
        position: absolute;
        width: 15px;
        height: 15px;
        left: 2px;
        top: 2px;
        border-radius: 999px;
        background: #ffffff;
        transition: transform 0.15s ease;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
      }
      .toggle input:checked + .toggle-track {
        background: var(--toggle-on);
      }
      .toggle input:checked + .toggle-track::before {
        transform: translateX(15px);
      }
      .reply-form {
        display: flex;
        gap: 6px;
        align-items: flex-end;
      }
      .reply-textarea {
        flex: 1 1 auto;
        min-width: 0;
        font: inherit;
        font-size: 12.5px;
        line-height: 1.4;
        padding: 7px 10px;
        border-radius: 7px;
        border: 1px solid var(--border);
        background: var(--bg);
        color: var(--text);
        resize: none;
        overflow-y: auto;
        min-height: 34px;
        max-height: 140px;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      button.send-btn,
      button.icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 34px;
        height: 34px;
        padding: 0;
        border-radius: 7px;
        flex-shrink: 0;
      }
      button.icon-btn {
        width: 28px;
        height: 28px;
        border-color: transparent;
        background: transparent;
        color: var(--muted);
      }
      button.icon-btn:hover {
        background: var(--surface-muted);
        color: var(--text);
      }
      .send-btn svg,
      .icon-btn svg {
        width: 15px;
        height: 15px;
        display: block;
      }
      /* Pop-out transcript drawer */
      .drawer-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.4);
        display: none;
        justify-content: flex-end;
        z-index: 50;
      }
      .drawer-backdrop.open {
        display: flex;
      }
      .drawer {
        width: min(520px, 100vw);
        height: 100vh;
        background: var(--surface);
        border-left: 1px solid var(--border);
        display: flex;
        flex-direction: column;
        box-shadow: -12px 0 32px rgba(0, 0, 0, 0.2);
      }
      .drawer-header {
        padding: 14px 18px;
        border-bottom: 1px solid var(--border);
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .drawer-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .drawer-body {
        flex: 1 1 auto;
        overflow-y: auto;
        padding: 16px 18px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .msg-row {
        display: flex;
        flex-direction: column;
        max-width: 86%;
      }
      .msg-row.customer {
        align-self: flex-start;
      }
      .msg-row.agent,
      .msg-row.specialist {
        align-self: flex-end;
      }
      .msg-role {
        font-size: 10.5px;
        font-weight: 600;
        color: var(--muted);
        margin-bottom: 3px;
        padding: 0 2px;
      }
      .msg-row.agent .msg-role,
      .msg-row.specialist .msg-role {
        text-align: right;
      }
      .msg-bubble {
        padding: 8px 11px;
        border-radius: 10px;
        font-size: 13px;
        line-height: 1.45;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .msg-row.customer .msg-bubble {
        background: var(--surface-muted);
        color: var(--text);
      }
      .msg-row.agent .msg-bubble {
        background: var(--blue-bg);
        color: var(--text);
      }
      .msg-row.specialist .msg-bubble {
        background: var(--accent);
        color: var(--accent-text);
      }
      .msg-row.system {
        align-self: center;
        max-width: 92%;
        margin: 4px 0;
      }
      .msg-system-line {
        font-size: 11.5px;
        color: var(--muted);
        text-align: center;
        padding: 4px 10px;
        border-radius: 999px;
        background: var(--surface-muted);
      }
      .drawer-status {
        padding: 24px 16px;
        text-align: center;
        color: var(--muted);
        font-size: 13px;
      }
      .drawer-footer {
        padding: 12px 18px 16px;
        border-top: 1px solid var(--border);
        background: var(--surface);
      }
      .drawer-controls {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-top: 12px;
        padding-top: 10px;
        border-top: 1px solid var(--border);
      }
      .drawer-toggles {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 14px;
      }
    </style>
  </head>
  <body>
    <div class="wrap">
      <header>
        <div>
          <h1>Fieldmade Support Ops</h1>
          <p class="subtitle">
            Change order statuses to trigger live customer updates, and click any support chat or escalation to view the conversation.
          </p>
        </div>
        <div class="header-actions">
          <button type="button" id="refresh-btn">Refresh</button>
          <button type="button" id="reset-btn">Reset Demo</button>
        </div>
      </header>

      <section>
        <h2>Orders</h2>
        <div class="table-card">
          <table>
            <thead>
              <tr>
                <th>Order ID</th>
                <th>Status</th>
                <th class="wrap-2">Cancel<br />Eligible</th>
                <th class="wrap-2">Return<br />Eligible</th>
                <th>Item</th>
                <th>Amount</th>
                <th>Name</th>
                <th>Address</th>
                <th>Shipping Status</th>
                <th>Support</th>
              </tr>
            </thead>
            <tbody id="orders-body"></tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>Escalation Queue <span class="pill" id="ticket-count">0</span></h2>
        <div class="table-card" id="tickets-table-wrap">
          <table>
            <thead>
              <tr>
                <th>Ticket ID</th>
                <th>Order ID</th>
                <th>Status</th>
                <th>Resolved</th>
                <th>Customer</th>
                <th>Reason</th>
                <th>Summary</th>
              </tr>
            </thead>
            <tbody id="tickets-body"></tbody>
          </table>
        </div>
        <div class="empty" id="tickets-empty" style="display: none">
          No escalations yet. Ask the agent to escalate a damaged item, carrier delay credit, or request a human.
        </div>
      </section>
    </div>

    <div class="drawer-backdrop" id="drawer-backdrop">
      <div class="drawer" role="dialog" aria-modal="true" aria-label="Support conversation">
        <div class="drawer-header" id="drawer-header"></div>
        <div class="drawer-body" id="drawer-messages"></div>
        <div class="drawer-footer" id="drawer-footer">
          <form class="reply-form" id="drawer-reply-form">
            <textarea
              id="drawer-reply-input"
              class="reply-textarea"
              rows="1"
              placeholder="Reply to send verbatim to the customer…"
            ></textarea>
            <button type="submit" class="primary send-btn" id="drawer-send-btn" title="Send reply" aria-label="Send reply"></button>
          </form>
          <div class="drawer-controls" id="drawer-controls"></div>
        </div>
      </div>
    </div>

    <script>
      const ordersBody = document.getElementById("orders-body");
      const ticketsBody = document.getElementById("tickets-body");
      const ticketsTableWrap = document.getElementById("tickets-table-wrap");
      const ticketsEmpty = document.getElementById("tickets-empty");
      const ticketCount = document.getElementById("ticket-count");
      const drawerBackdrop = document.getElementById("drawer-backdrop");
      const drawerHeader = document.getElementById("drawer-header");
      const drawerMessages = document.getElementById("drawer-messages");
      const drawerFooter = document.getElementById("drawer-footer");
      const drawerControls = document.getElementById("drawer-controls");
      const drawerReplyForm = document.getElementById("drawer-reply-form");
      const drawerReplyInput = document.getElementById("drawer-reply-input");
      const drawerSendBtn = document.getElementById("drawer-send-btn");

      let latestOrders = [];
      let latestTickets = [];
      let pendingMutation = false;
      let openTarget = null; // { kind: "ticket", ticketId } | { kind: "order", orderId }
      let latestTranscript = [];
      let transcriptSeq = 0;
      const draftReplies = new Map();
      const recentSpecialistReplies = new Map(); // ticketId -> Array<{ text, at, ts }>
      const transcriptCache = new Map(); // key -> Array<{ role, text, at }>
      const renderedTranscriptState = { key: null, count: 0 };

      function targetKey(target) {
        if (!target) return null;
        return target.kind === "ticket" ? "ticket:" + target.ticketId : "order:" + target.orderId;
      }

      const STATUS_LABELS = {
        processing: "Processing",
        in_transit: "In Transit",
        delayed: "Delayed (+4d)",
        delivered: "Delivered",
        cancelled: "Cancelled",
        open: "Open",
        replied: "Replied",
        resolved: "Resolved",
      };

      const STATUS_PRESETS = {
        processing: {
          status: "processing",
          note: "Order received — preparing for warehouse pick",
          eta: "Ships within 1 business day",
          delayedBusinessDays: 0,
        },
        in_transit: {
          status: "in_transit",
          note: "Departed carrier facility — moving on schedule",
          eta: "Tomorrow by 6 PM",
          delayedBusinessDays: 0,
        },
        delayed: {
          status: "in_transit",
          note: "Weather hold at regional hub",
          eta: "4 business days",
          delayedBusinessDays: 4,
        },
        delivered: {
          status: "delivered",
          note: "Delivered — left at front porch",
          delayedBusinessDays: 0,
        },
      };

      function formatStatus(status) {
        return STATUS_LABELS[status] || status;
      }

      function formatTicketStatus(ticket) {
        return formatStatus(ticket.status);
      }

      function mergeRecentReplies(ticketId, messages) {
        const recent = recentSpecialistReplies.get(ticketId);
        if (!recent || recent.length === 0) return messages;
        const now = Date.now();
        const fresh = recent.filter((r) => now - r.ts < 30_000);
        if (fresh.length === 0) {
          recentSpecialistReplies.delete(ticketId);
          return messages;
        }
        recentSpecialistReplies.set(ticketId, fresh);
        const serverCounts = new Map();
        for (const m of messages) {
          if (m.role !== "specialist") continue;
          serverCounts.set(m.text, (serverCounts.get(m.text) || 0) + 1);
        }
        const merged = [...messages];
        const stillPending = [];
        for (const item of fresh) {
          const count = serverCounts.get(item.text) || 0;
          if (count > 0) {
            serverCounts.set(item.text, count - 1);
          } else {
            stillPending.push(item);
            merged.push({ role: "specialist", text: item.text, at: item.at });
          }
        }
        if (stillPending.length === 0) recentSpecialistReplies.delete(ticketId);
        else recentSpecialistReplies.set(ticketId, stillPending);
        return merged;
      }

      function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function svgPaths(paths) {
        const ns = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(ns, "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("fill", "none");
        svg.setAttribute("stroke", "currentColor");
        svg.setAttribute("stroke-width", "2");
        svg.setAttribute("stroke-linecap", "round");
        svg.setAttribute("stroke-linejoin", "round");
        svg.setAttribute("aria-hidden", "true");
        for (const d of paths) {
          const p = document.createElementNS(ns, "path");
          p.setAttribute("d", d);
          svg.append(p);
        }
        return svg;
      }

      function sendArrowSvg() {
        return svgPaths(["M5 12h14", "m12 5 7 7-7 7"]);
      }

      function closeXSvg() {
        return svgPaths(["M18 6 6 18", "m6 6 12 12"]);
      }

      drawerSendBtn.append(sendArrowSvg());

      function autoResizeTextarea(textarea) {
        textarea.style.height = "auto";
        textarea.style.height = Math.min(textarea.scrollHeight, 140) + "px";
      }

      function createResolvedToggle(ticket, showLabel) {
        const label = el("label", "toggle-wrap");
        label.addEventListener("click", (e) => e.stopPropagation());
        const switchWrap = el("span", "toggle");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = ticket.status === "resolved";
        checkbox.setAttribute("aria-label", "Toggle resolved for " + ticket.ticketId);
        const track = el("span", "toggle-track");
        switchWrap.append(checkbox, track);
        if (showLabel) label.append(document.createTextNode("Resolved"));
        label.append(switchWrap);

        checkbox.addEventListener("change", async () => {
          await toggleTicketResolved(ticket.ticketId, checkbox.checked);
        });
        return label;
      }

      function createTakeoverToggle(ticket) {
        const label = el("label", "toggle-wrap");
        label.title =
          "When on, the eve agent stops responding independently so only specialist replies go to the customer.";
        label.addEventListener("click", (e) => e.stopPropagation());
        const switchWrap = el("span", "toggle");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = Boolean(ticket.humanTakeover);
        checkbox.setAttribute("aria-label", "Take over support for " + ticket.ticketId);
        const track = el("span", "toggle-track");
        switchWrap.append(checkbox, track);
        label.append(document.createTextNode("Take over support"), switchWrap);

        checkbox.addEventListener("change", async () => {
          await toggleTicketTakeover(ticket.ticketId, checkbox.checked);
        });
        return label;
      }

      async function emitOrderEvent(orderId, presetKey) {
        const payload = STATUS_PRESETS[presetKey];
        if (!payload) return;
        const res = await fetch(
          "/dashboard/orders/" + encodeURIComponent(orderId) + "/status",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          },
        );
        if (!res.ok) {
          await loadState();
          return;
        }
        await loadState();
      }

      async function toggleTicketTakeover(ticketId, enabled) {
        const prev = structuredClone(latestTickets);
        const target = latestTickets.find((t) => t.ticketId === ticketId);
        if (target) {
          target.humanTakeover = enabled;
          renderTickets(latestTickets);
          if (openTarget?.kind === "ticket" && openTarget.ticketId === ticketId) {
            renderDrawerChromeForTicket(target);
          }
        }
        pendingMutation = true;
        try {
          const res = await fetch(
            "/dashboard/tickets/" + encodeURIComponent(ticketId) + "/takeover",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ enabled }),
            },
          );
          if (!res.ok) {
            latestTickets = prev;
            renderTickets(latestTickets);
            return;
          }
          await loadState();
        } catch {
          latestTickets = prev;
          renderTickets(latestTickets);
        } finally {
          pendingMutation = false;
        }
      }

      async function toggleTicketResolved(ticketId, resolved) {
        const prev = structuredClone(latestTickets);
        const target = latestTickets.find((t) => t.ticketId === ticketId);
        if (target) {
          target.status = resolved ? "resolved" : target.replies.length > 0 ? "replied" : "open";
          if (resolved) target.humanTakeover = false;
          renderTickets(latestTickets);
          if (openTarget?.kind === "ticket" && openTarget.ticketId === ticketId) {
            renderDrawerChromeForTicket(target);
          }
        }
        pendingMutation = true;
        try {
          const res = await fetch(
            "/dashboard/tickets/" + encodeURIComponent(ticketId) + "/status",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ resolved }),
            },
          );
          if (!res.ok) {
            latestTickets = prev;
            renderTickets(latestTickets);
            return;
          }
          await loadState();
        } catch {
          latestTickets = prev;
          renderTickets(latestTickets);
        } finally {
          pendingMutation = false;
        }
      }

      async function sendTicketReply(ticketId, message) {
        const previousTickets = structuredClone(latestTickets);
        const previousTranscript = structuredClone(latestTranscript);
        const target = latestTickets.find((t) => t.ticketId === ticketId);
        const sentAt = new Date().toISOString();
        draftReplies.delete(ticketId);
        transcriptSeq++;

        const existingRecent = recentSpecialistReplies.get(ticketId) || [];
        recentSpecialistReplies.set(ticketId, [
          ...existingRecent,
          { text: message, at: sentAt, ts: Date.now() },
        ]);

        if (target) {
          target.replies = [
            ...target.replies,
            { author: "Support Specialist", message, sentAt },
          ];
          target.status = "replied";
          target.humanTakeover = true;
          renderTickets(latestTickets);
          if (openTarget?.kind === "ticket" && openTarget.ticketId === ticketId) {
            renderDrawerChromeForTicket(target);
            latestTranscript = [
              ...latestTranscript,
              { role: "specialist", text: message, at: sentAt },
            ];
            renderDrawerMessages(latestTranscript, true);
            drawerReplyInput.value = "";
            autoResizeTextarea(drawerReplyInput);
          }
        }

        pendingMutation = true;
        try {
          const res = await fetch(
            "/dashboard/tickets/" + encodeURIComponent(ticketId) + "/reply",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ message }),
            },
          );
          const data = await res.json();
          if (!res.ok) {
            recentSpecialistReplies.set(ticketId, existingRecent);
            latestTickets = previousTickets;
            latestTranscript = previousTranscript;
            draftReplies.set(ticketId, message);
            renderTickets(latestTickets);
            if (openTarget?.kind === "ticket" && openTarget.ticketId === ticketId) {
              renderDrawerMessages(latestTranscript, false);
            }
            return;
          }
          if (data.ticket && target) {
            target.status = data.ticket.status;
            target.humanTakeover = Boolean(data.ticket.humanTakeover);
            target.replies = data.ticket.replies;
            renderTickets(latestTickets);
            if (openTarget?.kind === "ticket" && openTarget.ticketId === ticketId) {
              renderDrawerChromeForTicket(target);
            }
          }
        } catch {
          recentSpecialistReplies.set(ticketId, existingRecent);
          latestTickets = previousTickets;
          latestTranscript = previousTranscript;
          draftReplies.set(ticketId, message);
          renderTickets(latestTickets);
          if (openTarget?.kind === "ticket" && openTarget.ticketId === ticketId) {
            renderDrawerMessages(latestTranscript, false);
          }
        } finally {
          pendingMutation = false;
        }
      }

      function statusKeyOf(order) {
        if (order.status === "in_transit" && order.delayedBusinessDays > 0) return "delayed";
        return order.status;
      }

      function renderOrders(orders) {
        ordersBody.replaceChildren();
        for (const order of orders) {
          const tr = document.createElement("tr");

          const idTd = el("td", "nowrap");
          idTd.append(el("div", "order-id", order.id));
          if (order.returnId) {
            const rmaWrap = el("div", "cell-sub");
            rmaWrap.append(el("span", "pill delivered", order.returnId));
            idTd.append(rmaWrap);
          }

          const statusTd = el("td", "nowrap");
          const currentKey = statusKeyOf(order);
          const select = el("select", "status-select " + currentKey);
          select.setAttribute("aria-label", "Status for " + order.id);
          const options = [
            { value: "processing", label: "Processing" },
            { value: "in_transit", label: "In Transit" },
            { value: "delayed", label: "Delayed (+4d)" },
            { value: "delivered", label: "Delivered" },
          ];
          if (currentKey === "cancelled") {
            options.push({ value: "cancelled", label: "Cancelled", disabled: true });
          }
          for (const opt of options) {
            const o = document.createElement("option");
            o.value = opt.value;
            o.textContent = opt.label;
            if (opt.disabled) o.disabled = true;
            if (opt.value === currentKey) o.selected = true;
            select.append(o);
          }
          select.addEventListener("change", async () => {
            select.disabled = true;
            try {
              await emitOrderEvent(order.id, select.value);
            } finally {
              select.disabled = false;
            }
          });
          statusTd.append(select);

          const cancelTd = el("td", "center");
          const cancelText = el(
            "span",
            "yn" + (order.eligibility.canCancel ? " yes" : ""),
            order.eligibility.canCancel ? "Yes" : "No",
          );
          if (order.eligibility.cancelReason) cancelText.title = order.eligibility.cancelReason;
          cancelTd.append(cancelText);

          const returnTd = el("td", "center");
          const returnText = el(
            "span",
            "yn" + (order.eligibility.canReturn ? " yes" : ""),
            order.eligibility.canReturn ? "Yes" : "No",
          );
          if (order.eligibility.returnReason) returnText.title = order.eligibility.returnReason;
          returnTd.append(returnText);

          const itemTd = document.createElement("td");
          itemTd.append(el("div", "", order.items.map((i) => i.name).join(", ")));
          if (order.items.some((i) => i.finalSale)) {
            itemTd.append(el("div", "cell-sub", "Final Sale"));
          }

          const amountTd = el("td", "mono nowrap", order.total);

          const nameTd = document.createElement("td");
          nameTd.append(el("div", "nowrap", order.customerName));
          if (order.customerEmail) {
            nameTd.append(el("div", "cell-sub", order.customerEmail));
          }

          const addressTd = el("td", "", order.customerAddress || "—");

          const shipTd = document.createElement("td");
          if (order.lastScan) shipTd.append(el("div", "", order.lastScan));
          const shipMeta = [];
          if (order.carrier && order.trackingNumber) {
            shipMeta.push(order.carrier + " " + order.trackingNumber);
          }
          if (order.eta) shipMeta.push("ETA: " + order.eta);
          if (order.daysSinceDelivery !== null) {
            shipMeta.push(order.daysSinceDelivery + "d ago");
          }
          if (order.delayedBusinessDays > 0) {
            shipMeta.push("Delayed " + order.delayedBusinessDays + "d");
          }
          if (shipMeta.length > 0) {
            shipTd.append(el("div", "cell-sub", shipMeta.join(" · ")));
          }

          const supportTd = document.createElement("td");
          const sup = order.support || {};
          const stack = el("div", "support-stack");
          if (sup.ticketId) {
            const escBtn = el("button", "support-chip " + (sup.ticketStatus || "open"), sup.ticketId);
            escBtn.type = "button";
            escBtn.title = "Open escalation " + sup.ticketId;
            escBtn.addEventListener("click", () => openTicketDrawer(sup.ticketId));
            stack.append(escBtn);
          } else if (sup.hasActiveChat) {
            const chatBtn = el("button", "support-chip chat", "Active chat");
            chatBtn.type = "button";
            chatBtn.title = "View connected support chat for " + order.id;
            chatBtn.addEventListener("click", () => openOrderChatDrawer(order.id));
            stack.append(chatBtn);
          }
          if (stack.childElementCount === 0) {
            supportTd.append(el("span", "meta", "—"));
          } else {
            supportTd.append(stack);
          }

          tr.append(
            idTd,
            statusTd,
            cancelTd,
            returnTd,
            itemTd,
            amountTd,
            nameTd,
            addressTd,
            shipTd,
            supportTd,
          );
          ordersBody.append(tr);
        }
      }

      function renderTickets(tickets) {
        ticketCount.textContent = String(tickets.length);
        ticketsBody.replaceChildren();
        if (tickets.length === 0) {
          ticketsTableWrap.style.display = "none";
          ticketsEmpty.style.display = "block";
          return;
        }
        ticketsTableWrap.style.display = "block";
        ticketsEmpty.style.display = "none";

        for (const ticket of tickets) {
          const tr = el("tr", "clickable-row");
          tr.title = "Click to open conversation for " + ticket.ticketId;
          tr.addEventListener("click", () => openTicketDrawer(ticket.ticketId));

          const idTd = el("td", "nowrap");
          idTd.append(el("span", "order-id", ticket.ticketId));

          const orderTd = el("td", "mono nowrap", ticket.orderId || "—");

          const statusTd = el("td", "nowrap");
          statusTd.append(el("span", "pill " + ticket.status, formatTicketStatus(ticket)));

          const resolvedTd = el("td", "nowrap");
          resolvedTd.append(createResolvedToggle(ticket, false));

          const customerTd = el("td", "nowrap", ticket.customerName || "—");

          const reasonTd = el("td", "nowrap", ticket.reason.replaceAll("_", " "));

          const summaryTd = el("td", "", ticket.summary);

          tr.append(idTd, orderTd, statusTd, resolvedTd, customerTd, reasonTd, summaryTd);
          ticketsBody.append(tr);
        }
      }

      function createCloseButton() {
        const closeBtn = el("button", "icon-btn");
        closeBtn.type = "button";
        closeBtn.title = "Close";
        closeBtn.setAttribute("aria-label", "Close conversation");
        closeBtn.append(closeXSvg());
        closeBtn.addEventListener("click", closeDrawer);
        return closeBtn;
      }

      function renderDrawerChromeForTicket(ticket) {
        drawerHeader.replaceChildren();
        const top = el("div", "drawer-top");
        const leftGroup = el("div", "row");
        leftGroup.append(
          createCloseButton(),
          el("span", "order-id", ticket.ticketId),
          el("span", "pill " + ticket.status, formatTicketStatus(ticket)),
        );
        if (ticket.orderId) leftGroup.append(el("span", "pill mono", ticket.orderId));
        top.append(leftGroup);

        const who = [ticket.customerName, ticket.reason.replaceAll("_", " ")]
          .filter(Boolean)
          .join(" · ");
        drawerHeader.append(top, el("div", "meta", who));

        drawerControls.replaceChildren();
        const toggles = el("div", "drawer-toggles");
        toggles.append(createTakeoverToggle(ticket), createResolvedToggle(ticket, true));
        drawerControls.append(toggles);
      }

      function renderDrawerHeaderForOrder(order) {
        drawerHeader.replaceChildren();
        const top = el("div", "drawer-top");
        const leftGroup = el("div", "row");
        leftGroup.append(
          createCloseButton(),
          el("span", "order-id", order.id),
          el("span", "pill replied", "Active chat"),
        );
        top.append(leftGroup);

        const who = [order.customerName, order.customerEmail].filter(Boolean).join(" · ");
        drawerHeader.append(top, el("div", "meta", who));
      }

      function buildMessageRow(msg) {
        if (msg.role === "system") {
          const row = el("div", "msg-row system");
          row.append(el("div", "msg-system-line", msg.text));
          return row;
        }
        const roleLabels = {
          customer: "Customer",
          agent: "eve Support Agent",
          specialist: "Support Specialist",
        };
        const row = el("div", "msg-row " + msg.role);
        row.append(
          el("div", "msg-role", roleLabels[msg.role] || msg.role),
          el("div", "msg-bubble", msg.text),
        );
        return row;
      }

      function renderDrawerMessages(messages, scrollToBottom) {
        const key = targetKey(openTarget);
        const wasNearBottom =
          drawerMessages.scrollHeight - drawerMessages.scrollTop - drawerMessages.clientHeight < 60;

        if (messages.length === 0) {
          renderedTranscriptState.key = key;
          renderedTranscriptState.count = 0;
          drawerMessages.replaceChildren(
            el("div", "drawer-status", "No messages recorded in this session yet."),
          );
          return;
        }

        const canAppend =
          renderedTranscriptState.key === key &&
          renderedTranscriptState.count > 0 &&
          messages.length >= renderedTranscriptState.count;

        if (canAppend) {
          for (let i = renderedTranscriptState.count; i < messages.length; i++) {
            drawerMessages.append(buildMessageRow(messages[i]));
          }
        } else {
          drawerMessages.replaceChildren();
          for (const msg of messages) {
            drawerMessages.append(buildMessageRow(msg));
          }
        }

        renderedTranscriptState.key = key;
        renderedTranscriptState.count = messages.length;

        if (scrollToBottom || wasNearBottom) {
          drawerMessages.scrollTop = drawerMessages.scrollHeight;
        }
      }

      async function loadOpenTranscript(scrollToBottom) {
        if (!openTarget) return;
        const target = openTarget;
        const key = targetKey(target);
        const seq = ++transcriptSeq;
        const cached = transcriptCache.get(key) || [];
        const baseUrl =
          target.kind === "ticket"
            ? "/dashboard/tickets/" + encodeURIComponent(target.ticketId) + "/transcript"
            : "/dashboard/orders/" + encodeURIComponent(target.orderId) + "/transcript";
        const url = cached.length > 0 ? baseUrl + "?after=" + cached.length : baseUrl;
        try {
          const res = await fetch(url, { cache: "no-store" });
          if (!res.ok || openTarget !== target || seq !== transcriptSeq) return;
          const data = await res.json();
          if (!pendingMutation && openTarget === target && seq === transcriptSeq) {
            const delta = data.messages || [];
            const confirmed =
              data.after > 0 && data.after === cached.length ? [...cached, ...delta] : delta;
            transcriptCache.set(key, confirmed);
            latestTranscript =
              target.kind === "ticket"
                ? mergeRecentReplies(target.ticketId, confirmed)
                : confirmed;
            renderDrawerMessages(latestTranscript, scrollToBottom);
          }
        } catch {
          // Ignore transient poll errors.
        }
      }

      async function openTicketDrawer(ticketId) {
        const ticket = latestTickets.find((t) => t.ticketId === ticketId);
        if (!ticket) return;
        openTarget = { kind: "ticket", ticketId };
        const key = targetKey(openTarget);
        renderDrawerChromeForTicket(ticket);
        drawerFooter.style.display = "block";
        drawerReplyInput.value = draftReplies.get(ticketId) || "";
        autoResizeTextarea(drawerReplyInput);
        renderedTranscriptState.key = null;
        renderedTranscriptState.count = 0;

        const cached = transcriptCache.get(key);
        if (cached && cached.length > 0) {
          latestTranscript = mergeRecentReplies(ticketId, cached);
          renderDrawerMessages(latestTranscript, true);
        } else {
          drawerMessages.replaceChildren(el("div", "drawer-status", "Loading conversation…"));
        }
        drawerBackdrop.classList.add("open");
        await loadOpenTranscript(!cached || cached.length === 0);
      }

      async function openOrderChatDrawer(orderId) {
        const order = latestOrders.find((o) => o.id === orderId);
        if (!order) return;
        if (order.support && order.support.ticketId) {
          await openTicketDrawer(order.support.ticketId);
          return;
        }
        openTarget = { kind: "order", orderId };
        const key = targetKey(openTarget);
        renderDrawerHeaderForOrder(order);
        drawerFooter.style.display = "none";
        renderedTranscriptState.key = null;
        renderedTranscriptState.count = 0;

        const cached = transcriptCache.get(key);
        if (cached && cached.length > 0) {
          latestTranscript = cached;
          renderDrawerMessages(latestTranscript, true);
        } else {
          drawerMessages.replaceChildren(el("div", "drawer-status", "Loading conversation…"));
        }
        drawerBackdrop.classList.add("open");
        await loadOpenTranscript(!cached || cached.length === 0);
      }

      function closeDrawer() {
        openTarget = null;
        latestTranscript = [];
        renderedTranscriptState.key = null;
        renderedTranscriptState.count = 0;
        drawerBackdrop.classList.remove("open");
      }

      drawerBackdrop.addEventListener("click", (e) => {
        if (e.target === drawerBackdrop) closeDrawer();
      });

      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && openTarget) closeDrawer();
      });

      drawerReplyInput.addEventListener("input", () => {
        if (openTarget?.kind === "ticket") {
          draftReplies.set(openTarget.ticketId, drawerReplyInput.value);
        }
        autoResizeTextarea(drawerReplyInput);
      });

      drawerReplyInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          drawerReplyForm.requestSubmit();
        }
      });

      drawerReplyForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (openTarget?.kind !== "ticket") return;
        const msg = drawerReplyInput.value.trim();
        if (!msg) return;
        await sendTicketReply(openTarget.ticketId, msg);
      });

      async function loadState() {
        try {
          const res = await fetch("/dashboard/state", { cache: "no-store" });
          if (!res.ok) return;
          const data = await res.json();
          latestOrders = data.orders;
          renderOrders(latestOrders);
          if (!pendingMutation) {
            latestTickets = data.tickets;
            renderTickets(latestTickets);
            if (openTarget?.kind === "ticket") {
              const current = latestTickets.find((t) => t.ticketId === openTarget.ticketId);
              if (current) {
                renderDrawerChromeForTicket(current);
                await loadOpenTranscript(false);
              }
            } else if (openTarget?.kind === "order") {
              await loadOpenTranscript(false);
            }
          }
        } catch {
          // Ignore transient poll errors.
        }
      }

      document.getElementById("refresh-btn").addEventListener("click", () => loadState());
      document.getElementById("reset-btn").addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await fetch("/dashboard/reset", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ confirm: true }),
          });
          if (res.ok) {
            transcriptCache.clear();
            recentSpecialistReplies.clear();
            closeDrawer();
            await loadState();
          }
        } finally {
          btn.disabled = false;
        }
      });

      loadState();
      setInterval(() => {
        const active = document.activeElement;
        if (
          active &&
          (active.tagName === "INPUT" ||
            active.tagName === "SELECT" ||
            active.tagName === "TEXTAREA")
        ) {
          if (openTarget && active === drawerReplyInput) {
            loadOpenTranscript(false);
          }
          return;
        }
        loadState();
      }, 3000);
    </script>
  </body>
</html>`;
}
