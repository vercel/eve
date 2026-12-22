---
"eve": patch
---

Build Docker sandbox templates with resources when the Docker daemon cannot see the agent's local filesystem, such as an agent running inside a container against the host Docker socket.

The template build container now receives resources through `docker cp` instead of a bind mount. Thanks @justAnArthur for reporting this in #8195.
