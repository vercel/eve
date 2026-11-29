---
"eve": patch
---

Arm the schedules of a bundle the deployment serves for another agent under the deployment's own. A request that the compiled-artifacts override sends to another agent's bundle now resolves that bundle's schedule collections from the deployment's own artifacts, matched by name, so the `schedule__*` tools arm timers whose deliveries the deployment receives. Before, they armed timers on a queue only the other agent's own deployment reads, and every delivery was dropped. A collection the deployment does not mount is left out of the bundle.
