# Band dashboard

Status: ✅ +page.svelte

One query, `getBandDashboard`: pending actions (unpaid reservations; for owners and admins, draft events, unread enquiries and unanswered invites), upcoming reservations and events in one list, then a four-step setup checklist whose invite step a one-person project can dismiss, then the press kit progress (#3128, #3134)

## Rider to-dos

A staff `tech_rider` request against the band's directory entry, for a show that has not started, adds one to-do per rider document that is not done (input list, stage plot, rider details), each linking to that document's `?tab=` on `/band/[slug]/rider` (#3330). Any member sees them, since any member can fill in the rider; staff do not. A to-do is due on the request's due date, else when the show starts. Document state comes from `riderDocuments()`, the same answer as the rider page's tab badges.

Not rider rungs on the press kit checklist, because #482 keeps the press kit a booking document with nothing technical in it (#3330).
