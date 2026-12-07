# Payments view

Status: ✅ /staff/system/transactions/payments

Transactions, in the System panel (#3112): cached Stripe Payment Records (cash + credit-covered). Filterable list + per-user table on user detail page. Its header links `/staff/system/transactions/settings`, where the committee position on unmatched door payment tasks is set (#2940)

Stale Payment due rows: the 30 confirmed, unpaid bookings that ended before 2026-11-24 were comped once, by migration `reservation_stale_unpaid_waiver` (#3414). Each has a `reservation.comped` audit row by System.
