-- Staff-created member bookings stored an empty booker_id (#3447). The staff
-- flow sets created_by_user_id to the booked member and created_by_staff_id to
-- the desk user, so only rows with a staff id are touched.
UPDATE `reservation` SET `booker_id` = `created_by_user_id` WHERE `booker_type` = 'user' AND `booker_id` = '' AND `created_by_staff_id` IS NOT NULL;
