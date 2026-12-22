---
"eve": patch
---

Build Docker sandbox templates with resources when the Docker daemon can't see the agent's filesystem, such as an agent in a container that uses the host's Docker socket. The build container now receives the resources through `docker cp` instead of a bind mount.
