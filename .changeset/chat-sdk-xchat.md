---
"eve": minor
---

Add an encrypted XChat channel template, `eve add channel/chat-sdk-xchat`, for XChat DMs and group chats through the Chat SDK.

`chatSdkChannel()` now initializes Chat SDK before each channel event, so adapters that set up clients or unlock keys in `initialize()`, such as XChat, can reply from Workflow steps on an instance that never served the webhook. When initialization fails, eve retries it on the next channel event, webhook, or attachment download instead of leaving the instance unable to post.

The XChat template needs a bot token, a Juicebox PIN, and the app's consumer secret, and installs the adapter's encryption packages, `@xdevplatform/chat-xdk`, `@xdevplatform/xdk`, and `juicebox-sdk`.
