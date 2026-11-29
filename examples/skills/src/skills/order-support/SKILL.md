---
name: order-support
description: Answer a customer's question about an order, and decide whether it can be refunded. Use when a user mentions an order number, a delivery, or a refund.
license: MIT
metadata:
  version: "1.0.0"
---

# Order support

1. Ask for the order number if the user did not give one. Order numbers look like `A-1001`.
2. Call the `get-order` tool with that number. Never guess an order's status.
3. If the user asks for a refund, read `references/refund-policy.md` and apply it to the order you fetched.
4. To quote a refund amount, follow `scripts/refund-amount.py`; do not estimate it.
5. Answer in two or three sentences. State the order status first.
