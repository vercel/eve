---
"eve": patch
---

Stage inbound attachments with fewer whole-file copies: downloads with a declared length fill one buffer instead of concatenating chunks, `writeBinaryFile` hands its bytes to the sandbox without copying them, and PDFs too large to send inline are no longer decoded to count their pages.
