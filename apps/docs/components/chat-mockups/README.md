# Chat mockups

Live React mockups of a conversation in iMessage, Telegram, email, and web chat. One `ChatConversation` renders in any platform's UI, so a page writes its copy once and shows it in the channel the reader cares about.

The folder is self-contained so other marketing sites can copy it as-is: it imports only React, uses inline styles (no Tailwind, Next.js, or Remotion), and draws everything at a fixed CSS size (`DEVICE`) that callers scale with `zoom` or `transform`. The look follows the eve Remotion kit (`vercel-labs/vercel-remotion-design-skill`, `remotion/src/eve-kit/`), so stills, videos, and pages match.

```tsx
import { ChatMockup, FieldmadeLogo, type ChatConversation } from "@/components/chat-mockups";

const conversation: ChatConversation = {
  business: "Fieldmade",
  customer: { name: "Maya Lin", email: "maya@example.com" },
  subject: "Where's my order?",
  lines: [
    { from: "customer", text: "Hey, where's my order?" },
    { from: "agent", text: "It's on hold in Chicago, now due in 2 business days." },
    { divider: "Today 4:12 PM" },
    { from: "agent", text: "Good news: it was just delivered." },
  ],
};

<ChatMockup conversation={conversation} logo={FieldmadeLogo} platform="telegram" />;
<ChatMockup conversation={conversation} platform="email" variant="thread" />;
```

- `variant="device"` (default) draws a phone with the app's header and composer. Messages align to the bottom, so long threads show their latest messages.
- `variant="thread"` draws only the messages on the app's background, for step-by-step crops.
- `author` on an agent line names the teammate who replied. Email shows it as the sender and web chat above the bubble; iMessage and Telegram show every agent line as the business.
- `logo` draws the business's mark wherever the app shows its avatar: the iMessage contact photo, the Telegram bot avatar, the email sender, and the web chat badge and site header. It receives `{ size, shape }`, where `shape` is `circle` for avatars and `square` for app icons. Without it, mockups show the business's initial. `FieldmadeLogo` in `brands/` is the demo store's mark.
- `attachment` lines draw a damaged-box photo or a return label; add kinds in `shared.tsx`.

The people and orders in eve's examples are the support agent template's fictional demo data.
