---
"eve": minor
---

Add proxy `response` rules to `SandboxNetworkRule` and export `SandboxNetworkResponse` from `eve/sandbox` so firewall network policies can answer matched or unclaimed requests on an allowed domain directly from the proxy without contacting the destination.
