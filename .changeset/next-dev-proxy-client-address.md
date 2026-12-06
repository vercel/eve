---
"eve": patch
---

`localDev()` on `eve dev` now refuses callers on other machines that reach it through the development proxy of `withEve`, the eve Vite, Nuxt, TanStack Start, and SvelteKit integrations, or `vercel dev`, including when `EVE_BASE_URL` points an integration at an `eve dev` you started.

`eve dev` also stops treating callers of other local proxies that add forwarding headers, such as `X-Forwarded-For`, as `local-dev`. Put a real authenticator in front of a development server you expose through such a proxy.

The eve Vite, TanStack Start, SvelteKit, and Nuxt dev servers also stop serving the project's `.eve` directory, which holds local session history, logs, traces, and uploaded attachments, while keeping Vite's default denied files.
