# Membership / subscription

Status: ✅ Full flow

Sliding scale, in-app checkout, credit balance, benefits grid, the card on file and billing history, cancel and resume — the Stripe billing portal is gone Free hours are lots (#3512). Each renewal grants the plan as hours that lapse at the period end, so unused hours lapse as the next grant lands, as the old monthly reset did. A booking is paid from the lots still live when its session starts, soonest expiry first, and a cancelled booking returns hours to the lots they came from. Cancelling the subscription lapses its hours and leaves hours from other origins. Staff-added hours are subscription hours. Hours that never lapse (gifts, volunteering) arrive in later changes. The workflow is in `docs/development/business-workflows.md`, section 3.
