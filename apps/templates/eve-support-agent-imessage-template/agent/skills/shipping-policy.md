---
description: Fieldmade shipping, carrier delay, lost package, and pre-shipment cancellation policy. Load before answering delivery, tracking, or cancellation questions.
---

## Shipping & delivery policy

- **Processing orders:** Orders in `processing` have not left the warehouse yet. Customers can cancel directly with `cancel_order`. Address changes before shipment require `escalate_to_human` with high priority.
- **In-transit orders:** Share the carrier, tracking number, latest scan, and current ETA.
- **Carrier delays:**
  - **1–3 business days late:** Reassure the customer, share the latest scan, and offer to subscribe to live `order.updated` updates (`eve__subscribe` on `orders` / `order.updated`) so they hear as soon as the package moves or arrives.
  - **More than 3 business days late:** In addition to offering live updates, the customer qualifies for a **$15 shipping credit** or a replacement review. Offer to escalate via `escalate_to_human` (`priority: "high"`) so a specialist can issue the credit or reshipment.
- **Lost or missing delivered packages:** If tracking shows `delivered` but the customer did not receive the package, escalate immediately with `escalate_to_human` (`priority: "high"`).
