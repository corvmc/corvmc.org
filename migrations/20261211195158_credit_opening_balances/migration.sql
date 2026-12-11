-- One opening row per member holds the free hours they have today, so replaying the ledger
-- from it gives the cached balance. Amount 0 keeps SUM(amount) equal to the cache. The hours
-- lapse at the member's current period end, as the monthly reset does today; a member with
-- hours and no subscription gets now, because those hours cannot be spent (#3512).
INSERT INTO `credit_transaction` (`user_id`, `credit_type`, `amount`, `balance_after`, `source`, `source_id`, `description`, `origin`, `expires_at`, `created_at`)
SELECT `u`.`id`, 'free_hours', 0, `u`.`credit_free_hours`, 'opening_balance', NULL, 'Opening balance', 'subscription',
  COALESCE(unixepoch(json_extract(`u`.`subscription`, '$.creditsResetAt')), unixepoch()), unixepoch()
FROM `user` `u`
WHERE (`u`.`credit_free_hours` > 0
    OR EXISTS (SELECT 1 FROM `credit_transaction` `t` WHERE `t`.`user_id` = `u`.`id` AND `t`.`credit_type` = 'free_hours'))
  AND NOT EXISTS (SELECT 1 FROM `credit_transaction` `o` WHERE `o`.`user_id` = `u`.`id` AND `o`.`credit_type` = 'free_hours' AND `o`.`source` = 'opening_balance');
