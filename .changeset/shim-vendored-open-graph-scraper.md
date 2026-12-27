---
"eve": patch
---

Replace the vendored `open-graph-scraper` used by the Photon iMessage adapter with a small built-in Open Graph reader, so the published bundle and SBOM no longer ship `cheerio` and `domutils@3.2.2` (CVE-2026-145164, CVE-2026-145165).
