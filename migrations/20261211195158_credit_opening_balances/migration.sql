-- One opening row per member holds the free hours they have today, so replaying the ledger
-- from it gives the cached balance. Amount 0 keeps SUM(amount) equal to the cache. A member
-- with a reset date keeps the hours until it, as the monthly reset does today. A member with
-- hours and no reset date keeps them for good, as a gift that never expires (#3512).
INSERT INTO `credit_transaction` (`user_id`, `credit_type`, `amount`, `balance_after`, `source`, `source_id`, `description`, `origin`, `expires_at`, `created_at`)
SELECT `u`.`id`, 'free_hours', 0, `u`.`credit_free_hours`, 'opening_balance', NULL,
  CASE WHEN unixepoch(json_extract(`u`.`subscription`, '$.creditsResetAt')) IS NULL
    THEN 'Opening balance, carried over without a subscription' ELSE 'Opening balance' END,
  CASE WHEN unixepoch(json_extract(`u`.`subscription`, '$.creditsResetAt')) IS NULL
    THEN 'gift' ELSE 'subscription' END,
  unixepoch(json_extract(`u`.`subscription`, '$.creditsResetAt')), unixepoch()
FROM `user` `u`
WHERE (`u`.`credit_free_hours` > 0
    OR EXISTS (SELECT 1 FROM `credit_transaction` `t` WHERE `t`.`user_id` = `u`.`id` AND `t`.`credit_type` = 'free_hours'))
  AND NOT EXISTS (SELECT 1 FROM `credit_transaction` `o` WHERE `o`.`user_id` = `u`.`id` AND `o`.`credit_type` = 'free_hours' AND `o`.`source` = 'opening_balance');
