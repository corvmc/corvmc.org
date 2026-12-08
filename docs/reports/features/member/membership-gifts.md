# Membership gifts

Status: ✅ /member/membership

A member turns on a gift link on their Membership page and anyone can pay for their membership at `/gift/<token>` with no account (#3464). The amount lands as credit on the member's Stripe customer balance, which each contribution invoice draws down before a card is charged, and the member is told who gave it. The page shows the gifts received, the credit left and the date it stops covering the contribution. Staff see every gift at `/staff/system/transactions/gifts` and, holding `finance.refund`, can refund one: the gifter's charge is returned, the unspent credit is taken back and the ledger rows are reversed. A gift cannot be declined.
