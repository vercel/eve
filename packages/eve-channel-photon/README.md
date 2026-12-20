# @eve/channel-photon

Companion package providing the Photon iMessage channel for `eve` agents.

```bash
pnpm add @eve/channel-photon chat
```

```ts
import { connectPhotonCredentials } from "@vercel/connect/eve";
import { photonIMessageChannel } from "@eve/channel-photon";

export default photonIMessageChannel({
  credentials: connectPhotonCredentials("photon/my-agent"),
});
```

This package replaces the deprecated `eve/channels/photon` export (which will be removed in `eve` 2.0).
