---
description: Fieldmade return, refund, and final-sale policy. Load before answering return, exchange, cancellation, or refund questions.
---

## Return & refund policy

- **Return window:** Standard items may be returned within **30 days** of delivery.
- **Condition:** Items must be unused and in original packaging. Refunds go back to the original payment method within 5–7 business days of carrier scan.
- **Unshipped orders:** Orders still in `processing` cannot be returned because they have not shipped. Offer to cancel the order with `cancel_order` instead.
- **In-transit orders:** Orders currently `in_transit` cannot be cancelled or returned until delivered. Offer to watch the shipment for delivery updates (`eve__subscribe` on `orders` / `order.updated`) so they can start a return right after it arrives.
- **Final-sale items:** Items marked **Final Sale** are not eligible for standard returns or refunds.
- **Exceptions (escalate to human):**
  - Damaged, defective, or wrong item received (even on final-sale items).
  - Return requests outside the 30-day window where the customer asks for an exception.
  - Partial billing issues or duplicate charges.

## Action rules

- When an order is eligible, use `request_return` to issue the return authorization and share the returned `returnId`.
- Never promise a manual refund or policy override on your own; create a ticket with `escalate_to_human` so a specialist can review it.
