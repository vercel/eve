---
"eve": patch
---

Stop treating `clientContext` on an approval answer as queued turn input that schedules extra model steps or keeps parked turns spinning, while still applying it to later model calls in the same turn and clearing it when the turn settles.

Thanks @warmwind for reporting this in #4507.
