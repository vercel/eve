---
"eve": patch
---

Replace small Zod schemas in OIDC discovery (`channel/auth/oidc.ts`), Vercel project link lookup (`internal/vercel/project-link.ts`), and loopback URL validation (`shared/network-address.ts`) with plain runtime validators so those helpers no longer pull Zod into server chunks.
