---
"eve": patch
---

Bound in-request World turns (`deliver`, detached `deliver`, and `wake`) by the platform's runtime deadline, so HTTP and channel turns on Vercel hand over before the function timeout instead of being killed mid-turn.
