// Single source of truth for D1 table dependency order (parents → children).
// Used to order data INSERTs (parent-first) and DELETEs (child-first, i.e. reversed),
// because D1 enforces foreign keys and ignores PRAGMA defer_foreign_keys on import.
//
// When the schema gains a table with foreign keys, add it here in dependency order:
// a table must appear AFTER every table it references.
export const tableOrder = [
	// roots → leaves
	'user',
	'recurring_series',
	'group',
	// Moved up from beside its votes and edits: it references only `user`, and
	// `project` references it. Position here is semantic, not cosmetic.
	'suggestion',
	// References user, group and suggestion; `project.ballot_id` points back at it.
	'ballot',
	// References user, group, suggestion and ballot. Must precede everything that carries
	// `project_id`: work_order, purchase_order, acquisition, event.
	'project',
	// References project and group.
	'project_committee',
	// References project; work_order.section_id points at it.
	'project_section',
	// References user and group; parent of directory_tag.
	'directory_entry',
	// References group.
	'band_site',
	// References user twice (subject + granter). No children.
	'instructor',
	'reservation',
	// References nothing; `event.venue_id` references it, so it must precede
	// `event`. Sits with the other rootless tables rather than beside it.
	'venue',
	// References venue and user; `event_listing.import_source_id` points at it.
	'calendar_source',
	// An outside party: references directory_entry. Parent of contractor_detail,
	// vendor_detail, sponsorship, grant_application, contractor_job, contact,
	// party_role, purchase_order and market_vendor. The
	// two funding tables also reference project, which comes first.
	'organization',
	'contractor_detail',
	'vendor_detail',
	'sponsorship',
	'grant_application',
	'equipment_category',
	'inventory_location',
	'volunteer_certification',
	'inventory_item',
	'inventory_asset',
	'acquisition',
	// References user, and is the parent of purchase_order_line. Note that
	// `acquisition.purchase_order_id` carries no foreign key — adding one to an
	// existing table is a rebuild in SQLite, which on D1 would take
	// `acquisition_line` with it — so it imposes no ordering here.
	'purchase_order',
	// References `project` and `user`, so it clears after both.
	'financial_entry',
	'bill',
	// References user and bill, so it follows both.
	'expense',
	// A root: no foreign key at all. `subject_id` is polymorphic, so it names
	// reservations and signups without referencing either.
	'reminder_sent',
	// A root: no foreign key. `subject_id` is polymorphic, like reminder_sent's.
	'outbox_message',
	// The ops half of a show, and no longer downstream of the listing: nothing on
	// it points at one since #1202. It comes first because `event_listing` now
	// references *it*.
	'production',
	// Names the production it announces, so it follows one.
	'event_listing',
	// References event_listing and user, so it follows both.
	'donation',
	// Cascades from production, so it clears with it.
	'production_expense',
	// Cascades from production; counted_by_user_id is set null.
	'production_till_count',
	// References event_listing and directory_entry, so it clears before both.
	'artifact_request',
	// References sponsorship and event_listing, so it follows both.
	'sponsor_placement',
	// `media` references user; `media_attachment` references media. Its
	// attachable_type/attachable_id parent link carries no foreign key by design
	// (docs/architecture/domain-model.md#already-unified-references), so it constrains nothing else in this order.
	'media',
	'media_attachment',
	// References media and user, so it follows both; nothing references it.
	'media_removal',
	'campaign',
	'audience',
	'subscriber',
	// A person at a party: child of directory_entry, organization, user and
	// subscriber, so it wipes before each.
	'contact',
	// What an organization or a contact is to CMC: child of both.
	'party_role',
	// Since band chat it also references `group` (nullable owner, null = CorvMC),
	// which is already well above this line; and since filing (#2622) the
	// organization and contact it was filed to.
	'inbox_thread',
	// Both reference event_listing; market_vendor also references inbox_thread
	// and user, so they sit after all three.
	'market_day',
	'market_vendor',
	'help_categories',
	// References help_categories and user; `volunteer_role.briefing_article_id` points at it.
	'help_articles',
	'roles',
	'volunteer_role',
	// References user. Ahead of work_order because the shift now carries
	// `duty_list_id` — provenance for the list that stamped it out.
	'duty_list',
	// References duty_list and volunteer_role.
	'duty_list_item',
	// Both ends reference duty_list_item (#2625).
	'duty_list_item_dependency',
	// References volunteer_role, project and user; work_order points back at it.
	'maintenance_schedule',
	// A committee's positions. References only group; work_order.position_id
	// points at it, so it precedes work_order.
	'group_position',
	// references volunteer_role + event + duty_list + reservation, and is
	// referenced by volunteer_signup, volunteer_hour_log, work_task and
	// member_orientation, so it sits between them.
	'work_order',
	// References organization, user and work_order, so it follows
	// all of them.
	'contractor_job',
	// The checklist inside one work order. References work_order and user.
	'work_task',
	// References user, work_order and reservation, so it follows all three.
	'member_orientation',
	// Both reference work_order and user.
	'volunteer_shift',
	'work_order_assignee',
	// Both ends reference work_order (#2625).
	'work_order_dependency',
	'volunteer_signup',
	// References reservation (the claiming booking).
	'lock_pool_code',
	// independents (no FKs)
	'closure',
	'lock_fallback_code',
	// References user twice (holder + granting staff), so it follows `user`.
	'lock_member_code',
	// References user three times (holder, issuer, receiver).
	'access_holding',
	'inbox_channel_config',
	'verification',
	// leaves
	'model_has_roles',
	'directory_tag',
	'group_slug_history',
	'campaign_audience',
	'campaign_send',
	'session',
	'audience_member',
	'acquisition_line',
	// References purchase_order and inventory_item, so it clears before neither.
	'purchase_order_line',
	// References inventory_location and user; inventory_loan points at it.
	'inventory_kit_loan',
	'inventory_loan',
	// References inventory_asset, inventory_loan and user. `work_order_id` points
	// at work_order but carries no foreign key -- the two schema modules
	// would otherwise import each other -- so it imposes no ordering here.
	'work_request',
	'stock_movement',
	// References inventory_item and help_article, so it clears before neither.
	'inventory_item_article',
	'notification_preference',
	'notification',
	'account',
	'group_member',
	// Grant rows: each references only its carrier, and nothing references them.
	'group_capability',
	// A holder references a position and a roster row.
	'group_position_holder',
	// References only `user`; its choices reference it and `group`, so the pair
	// sits together and after both.
	'group_application',
	'group_application_choice',
	'payment_cache',
	// References event_listing and group.
	'ticket_sale',
	// The bill: references event and band, so it wipes before either. It sits
	// above `ticket` because a guest ticket points at the act it was issued for.
	'event_band',
	'ticket',
	'event_rsvp',
	'event_attendance',
	// The run of show: references production and event_band, so it lands after
	// both. Note it sits well below `production` — its other parent is the bill.
	'production_slot',
	// Shared advertising: references event and group, so it wipes before either.
	'event_group',
	'group_invite',
	// References only `user`, three times, all set null.
	'member_invite',
	// A gift references its recipient, so it follows `user`.
	'membership_gift',
	// One row per reminder sent for a gift; references the gift only.
	'membership_gift_reminder',
	// Group documents: child of group and user, nothing is a child of it.
	'file',
	// The tech rider, three deep: `rider` is a child of group and user,
	// `rider_element` of rider, user and inventory_item, `rider_input` of rider_element and user.
	// All three clear before `user`, which is why they sit here rather than
	// beside `band_site` up top.
	'rider',
	'rider_element',
	'rider_input',

	// The packing list, two deep: `packing_list` is a child of group and user,
	// `packing_item` of packing_list and user.
	'packing_list',
	'packing_item',
	// A note on a party's timeline: child of organization, contact and user.
	'activity',
	// The contact-sheet link: child of directory_entry and user.
	'directory_entry_link',
	'credit_transaction',
	'inbox_message',
	// An announcement: child of group, user and the message it was posted as.
	'group_announcement',
	'inbox_note',
	'inbox_participant',
	// The band inbox's per-reader cursor: child of inbox_thread and user.
	'inbox_group_read',
	'inbox_thread_tag',
	// Per-user saved queue filters. After user, like every other row keyed to a
	// person, and unrelated to inbox_thread — it stores filters, not threads.
	'inbox_saved_view',
	'content_flag',
	// After content_flag as well as user: it carries the report that cost the
	// member their standing, in whichever scope. One table where there were three
	// (community_event_standing, messaging_standing, suggestion_standing).
	'member_standing',
	// References user (the actor) and nothing else: `subject_id` is deliberately
	// not a foreign key, so the row survives the purge it records.
	'audit_log',
	// References content_flag (one appeal per upheld report) and user.
	'moderation_appeal',
	// References user and content_flag (the report a removal rests on).
	'account_removal',
	// References account_removal and user; no FK to the blocked address's account.
	'email_blocklist',
	'user_block',
	'suggestion_vote',
	// References user and group; parent of classified_post_tag.
	'classified_post',
	'classified_post_tag',
	'suggestion_edit',
	'volunteer_hour_log',
	'volunteer_profile',
	'volunteer_role_interest',
	'volunteer_shift_feedback',
	'member_certification',
	'volunteer_role_certification',
	'volunteer_role_capability',
	// A band's Stripe Connect account. Child of group, parent of nothing.
	'band_stripe_account',
	// The audio chain, and it is a chain: release → track → radio_play, each
	// referencing the one above it, so these four keep their relative order.
	'audio_release',
	'audio_track',
	'radio_play',
	// References audio_release and user, so it clears before either.
	'release_purchase',
	// A root: references nothing. Parent of local_resource.
	'local_resource_category',
	// References local_resource_category and user.
	'local_resource',
	// References user only; parent of incident_note.
	'incident',
	'incident_note',
	// What a task is about: child of work_order and of each record it can name,
	// incident and inbox_thread among them.
	'work_order_link',
	// References user only; its subject id is bare text.
	'wishlist_pledge',
	// These reference ballot, which sits beside suggestion above; two reference ballot_option.
	'ballot_option',
	'ballot_elector',
	'ballot_elector_override',
	'ballot_participation',
	'ballot_choice',
	'ballot_recorded_vote'
];

/**
 * `tableOrder` reversed — the child-first order rows must be DELETEd in — with
 * any table the database does not have skipped.
 *
 * Every full wipe goes through here rather than keeping its own copy of the
 * list. `scripts/seed-dev.ts` used to hand-maintain a second one, and it drifted:
 * `media` and `media_attachment` were never added, so `pnpm db:seed` on an
 * already-seeded database left the old rows in place and died on
 * `UNIQUE constraint failed: media.key` — an error that names the table but not
 * the cause. Deriving both callers from one list is what stops that recurring.
 *
 * Skipping absent tables rather than throwing is deliberate: a database built
 * from an older migration set is a normal thing to meet, and a table this list
 * names may simply not exist there yet.
 *
 * @param {Set<string>} present table names the database actually has.
 * @returns {string[]} tables to delete, children first.
 */
export function deleteOrder(present) {
	return [...tableOrder].reverse().filter((table) => present.has(table));
}
