---
"eve": patch
---

Batch session stream writes on actor hosts and read the session head only when the stream is idle, which roughly halves per-turn latency on world-backed sessions.
