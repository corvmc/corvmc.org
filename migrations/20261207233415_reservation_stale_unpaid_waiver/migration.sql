-- Waive the past unpaid bookings that ended before 2026-11-24 00:00 America/Los_Angeles
-- (#3414), as comp() does: cash_due_cents = 0 and one reservation.comped audit row each.
-- The cutoff is a literal so a replay waives the same rows. The audit insert runs first
-- because it reads cash_due_cents. A second run matches nothing: the update leaves
-- cash_due_cents at 0. The audit date and time use a fixed PDT/PST offset, valid for
-- instants from 2025-11-02 09:00Z.
INSERT INTO audit_log (id, action, actor_user_id, actor_name, actor_email, subject_type, subject_id, subject_label, details, created_at)
SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + abs(random()) % 4, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
	'reservation.comped', NULL, 'System', '', 'user', r.created_by_user_id, substr(u.name, 1, 200),
	json_object('reservationId', r.id,
		'date', strftime('%Y-%m-%d', r.starts_at + CASE WHEN r.starts_at >= 1772964000 AND r.starts_at < 1793523600 THEN -25200 ELSE -28800 END, 'unixepoch'),
		'startTime', strftime('%H:%M', r.starts_at + CASE WHEN r.starts_at >= 1772964000 AND r.starts_at < 1793523600 THEN -25200 ELSE -28800 END, 'unixepoch'),
		'endTime', strftime('%H:%M', r.ends_at + CASE WHEN r.ends_at >= 1772964000 AND r.ends_at < 1793523600 THEN -25200 ELSE -28800 END, 'unixepoch'),
		'waivedCents', coalesce(r.cash_due_cents, 0)),
	unixepoch()
FROM reservation r
LEFT JOIN "user" u ON u.id = r.created_by_user_id
WHERE r.status = 'confirmed' AND r.paid_at IS NULL AND r.refunded_at IS NULL
	AND (r.cash_due_cents IS NULL OR r.cash_due_cents > 0)
	AND r.booker_type NOT IN ('production', 'event_listing')
	AND r.ends_at < 1795507200;
--> statement-breakpoint
UPDATE reservation AS r SET cash_due_cents = 0, updated_at = unixepoch()
WHERE r.status = 'confirmed' AND r.paid_at IS NULL AND r.refunded_at IS NULL
	AND (r.cash_due_cents IS NULL OR r.cash_due_cents > 0)
	AND r.booker_type NOT IN ('production', 'event_listing')
	AND r.ends_at < 1795507200;
