-- Every gift names the address it went to; the next migration makes that NOT NULL.
UPDATE `membership_gift`
SET `recipient_email` = lower((SELECT `email` FROM `user` WHERE `user`.`id` = `membership_gift`.`recipient_user_id`))
WHERE `recipient_email` IS NULL AND `recipient_user_id` IS NOT NULL;
