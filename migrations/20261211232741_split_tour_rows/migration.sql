-- A tour is its own reservation, linked to the booking it precedes (#3511). A booking that
-- stored its tour in tour_minutes becomes a practice row starting after the tour, plus a tour
-- row for the half hour before it, with no charge. Cancelled and waitlisted rows are only
-- re-timed. tour_minutes goes to 0 on every split row, which is what makes a second run find
-- nothing and what the previous release reads as a plain window until this one deploys.
INSERT INTO `reservation` (`id`, `booker_type`, `booker_id`, `created_by_user_id`, `status`, `starts_at`, `ends_at`, `cash_due_cents`, `credits_used`, `tour_for_reservation_id`, `created_at`, `updated_at`)
SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + abs(random()) % 4, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
  'user', `r`.`created_by_user_id`, `r`.`created_by_user_id`, `r`.`status`, `r`.`starts_at`, `r`.`starts_at` + `r`.`tour_minutes` * 60, 0, 0, `r`.`id`, `r`.`created_at`, unixepoch()
FROM `reservation` `r`
WHERE `r`.`tour_minutes` > 0
  AND `r`.`status` NOT IN ('cancelled', 'waitlisted')
  AND `r`.`ends_at` - `r`.`starts_at` > `r`.`tour_minutes` * 60
  AND NOT EXISTS (SELECT 1 FROM `reservation` `t` WHERE `t`.`tour_for_reservation_id` = `r`.`id` AND `t`.`status` != 'cancelled');
--> statement-breakpoint
UPDATE `reservation` SET `starts_at` = `starts_at` + `tour_minutes` * 60, `tour_minutes` = 0, `updated_at` = unixepoch()
WHERE `tour_minutes` > 0 AND `ends_at` - `starts_at` > `tour_minutes` * 60;
