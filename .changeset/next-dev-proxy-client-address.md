---
"eve": patch
---

`localDev()` now sees each caller's real client address when `eve dev` runs behind the `withEve` Next.js dev proxy, so `next dev` clients on other machines are no longer treated as local.
