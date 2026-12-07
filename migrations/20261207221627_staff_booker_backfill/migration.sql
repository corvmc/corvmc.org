-- Staff-created member bookings stored an empty booker_id (#3447); the
-- member is created_by_user_id.
UPDATE `reservation` SET `booker_id` = `created_by_user_id` WHERE `booker_type` = 'user' AND `booker_id` = '';
