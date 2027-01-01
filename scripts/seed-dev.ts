/**
 * Seed the local D1 database with fake data for UI development.
 *
 * Usage:
 *   pnpm db:seed
 *
 * This is DESTRUCTIVE — it deletes all data and rebuilds from scratch. Running it
 * twice is fine: `deleteAll()` clears every table first. Do not run against
 * production.
 *
 * Prerequisites:
 *   - The local D1 file exists and is migrated. `pnpm db:reset` does that and
 *     then calls this, so it is the one command to reach for; `pnpm db:seed`
 *     alone re-seeds a database that is already there.
 *
 * This file is the ORCHESTRATOR and nothing else. Every seeder lives in its own
 * file under `scripts/seed/`, one per feature, and the only thing that lives
 * here is the order they run in — which is a dependency graph, so the comments
 * explaining *why* a call sits where it does are the most valuable thing in the
 * file. `e2e/prepare.ts` is the same shape for the e2e fixtures.
 *
 * To add a feature: one new file under `scripts/seed/`, one call below placed
 * where its inputs already exist, and one line in the summary block.
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, dispose } from './seed/db';
import { deleteAll } from './seed/teardown';
import { pendingSites } from './seed/pending';
import { seedRoles, seedUsers, seedAdminUser, seedUserRoles } from './seed/users';
import { seedOperations } from './seed/operations';
import { seedReservations, seedClosures, seedLockAccess } from './seed/reservations';
import { seedEvents } from './seed/events';
import { findRoomConflicts, resetRoom } from './seed/room';
import { seedVenues } from './seed/venues';
import { seedPartnerCalendars } from './seed/partner-calendars';
import { seedSponsors } from './seed/sponsors';
import { seedGrants } from './seed/grants';
import { seedContacts } from './seed/contacts';
import { seedPartyActivity } from './seed/party-activity';
import { seedBands } from './seed/bands';
import { SOLO_ACT_LOGIN, seedSoloAct } from './seed/solo-act';
import { seedGroups } from './seed/groups';
import { seedCommitteePositions, seedPositionTaggedTasks } from './seed/committee-positions';
import { seedBallots } from './seed/ballots';
import {
	GROUP_INVITEE_PERSONA,
	GROUP_LEADER_PERSONAS,
	seedGroupLeaders
} from './seed/group-leaders';
import { seedGroupDocuments } from './seed/group-documents';
import { seedGroupApplications } from './seed/group-applications';
import { seedDirectoryEntries } from './seed/directory';
import { seedDirectoryPersonas } from './seed/directory-personas';
import { seedInstructors } from './seed/instructors';
import { seedExternalActs, SEED_ACT_SHEET_TOKEN } from './seed/external-acts';
import { seedGroupSessions } from './seed/group-sessions';
import { seedBandEvents } from './seed/band-events';
import { seedCommunityEvents } from './seed/community-events';
import { seedCmcEventLineups } from './seed/lineups';
import { seedProductions } from './seed/productions';
import { seedArtifactRequests } from './seed/artifact-requests';
import { seedRunOfShow } from './seed/run-of-show';
import { seedActGuests } from './seed/guests';
import { seedBandReservations } from './seed/band-reservations';
import { seedBandSites, seedBandPageConfigs, seedFreePressKits } from './seed/band-sites';
import { seedRecurringSeries } from './seed/recurring';
import { seedFinancialEntries } from './seed/financial-entries';
import { seedExpenses, seedSpendingEntries } from './seed/expenses';
import { seedPaymentRecords } from './seed/payments';
import { seedTickets } from './seed/tickets';
import { seedRsvps } from './seed/rsvps';
import { seedNotifications, seedNotificationPreferences } from './seed/notifications';
import { seedCreditTransactions, seedOpeningBalances } from './seed/credits';
import { seedMarketing } from './seed/marketing';
import { seedEquipment, seedItemArticles } from './seed/equipment';
import { seedHelp, seedRoleBriefings } from './seed/help';
import { seedInbox } from './seed/inbox';
import { seedDirectMessages } from './seed/direct-messages';
import { seedBandEnquiries } from './seed/band-enquiries';
import { seedGroupChats } from './seed/group-chats';
import { seedContentFlags } from './seed/content-flags';
import { seedAuditLog } from './seed/audit';
import { seedContractors } from './seed/contractors';
import { seedLocalResources } from './seed/local-resources';
import { seedEquipmentReports } from './seed/equipment-reports';
import { seedSourcedTasks } from './seed/sourced-tasks';
import { seedCrewIncidentFiling, seedIncidents } from './seed/incidents';
import { seedMemberInvites } from './seed/member-invites';
import { seedDutyLists } from './seed/duty-lists';
import { seedFundedProjects, seedFundingWork } from './seed/funding';
import { seedOrientation } from './seed/orientation';
import { seedPracticeSpaceClearance } from './seed/practice-space';
import {
	seedEventLeadTasks,
	seedVolunteerRoles,
	seedVolunteerProfiles,
	seedVolunteerInterests,
	seedCertifications,
	seedWorkOrders,
	seedVolunteerHours,
	seedTasksAndShifts
} from './seed/volunteer';
import { seedVolunteerPersonas } from './seed/volunteer-personas';
import { seedSustainingPersonas } from './seed/sustaining-personas';
import { seedBannedPersona } from './seed/banned-persona';
import { seedFeeGatePersonas } from './seed/fee-gate-personas';
import { USAGE_PERSONAS, seedUsagePersonaLife, seedUsagePersonas } from './seed/usage-personas';
import { STYLE_PERSONAS, seedStylePersonaHistory, seedStylePersonas } from './seed/style-personas';
import { seedSuggestions } from './seed/suggestions';
import { seedModerationAppeals } from './seed/moderation-appeals';
import { seedClassifieds } from './seed/classifieds';
import { seedWishlistPledges } from './seed/wishlist-pledges';
import { seedProjects } from './seed/projects';
import { seedProjectCommittees } from './seed/show-project';
import { seedMaintenanceSchedules } from './seed/maintenance';
import { seedAudio } from './seed/audio';
import { seedRiders } from './seed/rider';
import { seedPacking } from './seed/packing';
import { seedBandTicketSale } from './seed/band-ticket-sale';
import { seedDoorSales } from './seed/door-sales';
import { seedMembershipGifts } from './seed/membership-gifts';
import { seedEventRecaps } from './seed/event-recaps';
import { seedMarket } from './seed/market';
import { seedVendorHost } from './seed/vendor-host';

async function main() {
	// The one room's ledger, shared by every seeder that books it. Reset here
	// rather than at module scope so a second run in one process starts clean.
	resetRoom();

	console.log('\nStarting dev seed...\n');

	// Off for the whole seed: the call order below is a dependency graph, not a
	// topological guarantee — several seeders backfill a parent after the child.
	// Turned back on at the end, before anything reads.
	await db.run(sql`PRAGMA foreign_keys = OFF`);

	await deleteAll();

	const roles = await seedRoles();
	// Before anyone is given a job: a job is a seat in it (#2992).
	await seedOperations();
	const adminUser = await seedAdminUser();
	const users = await seedUsers(20);
	await seedUserRoles(users, adminUser, roles);
	const allUsers = [adminUser, ...users];
	const reservations = await seedReservations(allUsers);
	await seedLockAccess(allUsers);
	await seedClosures();
	const events = await seedEvents(allUsers);
	// After the events, because it backfills every one of them into the room —
	// which is where they all were, there being nowhere else until this table.
	const venues = await seedVenues(events);
	const sponsors = await seedSponsors(events);
	const grants = await seedGrants();
	const bands = await seedBands(allUsers);
	// Appended rather than folded into `seedBands`: it brings its own persona and
	// login, and every downstream band seeder either maps over the whole array —
	// which should include it — or slices the first few, which should not.
	const soloAct = await seedSoloAct(roles);
	if (soloAct) bands.push(soloAct);
	// Same window as the solo act: the band has to be in the pending maps before
	// the entries and sites drain them. Appending covers the seeders that map the
	// whole array; the three that take `slice(0, n)` are handed it by name below,
	// which is why they grow an `alsoInclude` rather than a splice.
	const usage = await seedUsagePersonas(roles);
	if (usage) bands.push(usage.band);
	// Beside it and for the same reason. Its band is the one the create-band modal
	// leaves behind, so it is appended but deliberately not handed to the seeders
	// that fill a band in — half-made is the whole of what it is for.
	const style = await seedStylePersonas(roles);
	// The bare band and the three style bands both go in: downstream seeders map
	// the whole array, and the three exist precisely to be filled in (#996). The
	// bare one stays out of the `slice(0, n)` seeders — half-made is its point.
	if (style) bands.push(style.bareBand, ...style.styleBands);
	// Before the groups, which take their leaders from it. Kept out of `allUsers`
	// for the reason `seedGroupLeaders` gives.
	const groupLeaders = await seedGroupLeaders(roles);
	const groups = await seedGroups(allUsers, groupLeaders);
	// After the groups: it reads each committee's roster back.
	const committeePositions = await seedCommitteePositions();
	// After the bands and before the entries, which is the only window that works:
	// it reads `pendingTags` to point each persona at data the bulk seed actually
	// produced, and `seedDirectoryEntries` is what gives these accounts a listing
	// at all.
	const directoryPersonas = await seedDirectoryPersonas(roles);
	// Before anything that writes a lineup credit, because a credit names an
	// entry. Every user and group the seed creates exists by this point — the
	// last of them is `seedGroups` above — so it can still read them all back,
	// which is the property it was placed last for.
	const directory = await seedDirectoryEntries();
	const instructors = await seedInstructors(allUsers, adminUser);
	const externalActs = await seedExternalActs();
	const groupSessions = await seedGroupSessions(groups);
	const groupDocuments = await seedGroupDocuments(groups, allUsers);
	// After the groups, whose committees these name.
	const groupApplications = await seedGroupApplications(groups, allUsers);
	const bandEvents = await seedBandEvents(bands, allUsers, usage ? [usage.band] : []);
	await seedCommunityEvents(users, adminUser);
	// After the venues, whose rows the feeds belong to.
	const partnerFeeds = await seedPartnerCalendars(adminUser);
	await seedCmcEventLineups(events, bands);
	const recapPhotos = await seedEventRecaps(events, adminUser.id);
	// After the bill, because a production is the ops record for a night that
	// already has acts on it — and the index shows the two side by side.
	const productions = await seedProductions(events, allUsers);
	// After the productions, because a slot hangs off one — and it reads the bill
	// back rather than being handed it, the way the rider seeder reads a roster.
	const runOfShow = await seedRunOfShow(productions.rows);
	// After the bill: a guest is a ticket tied to one of its credits (#3274).
	const actGuests = await seedActGuests(productions.rows);
	// After the bill, because an ask is against a listing on it.
	const artifactRequests = await seedArtifactRequests(productions.rows);
	const bandReservations = await seedBandReservations(bands, usage ? [usage.band] : []);
	const bandSites = await seedBandSites(bands);
	const pageConfigs = await seedBandPageConfigs(bands);
	await seedFreePressKits(bands);
	const series = await seedRecurringSeries(allUsers);
	const payments = await seedPaymentRecords(allUsers, reservations);
	const financialEntries = await seedFinancialEntries(allUsers, reservations);
	const expenses = await seedExpenses(allUsers);
	const tickets = await seedTickets(allUsers, events);
	const rsvps = await seedRsvps(allUsers);
	const notifications = await seedNotifications(allUsers);
	const preferences = await seedNotificationPreferences(allUsers);
	await seedCreditTransactions(allUsers);
	// The upcoming show the event-scoped blast is about (#857).
	const upcomingShow = events.find((e) => e.status === 'published' && e.startsAt >= new Date());
	const marketing = await seedMarketing(allUsers, upcomingShow?.id);
	const eq = await seedEquipment(allUsers);
	const spendingEntries = await seedSpendingEntries();
	// After the equipment, which is the last thing it borrows from: the rest of
	// what a weekly booker accumulates — bookings, a ticket, credits — needs only
	// the events that already exist.
	const usageLife = usage
		? await seedUsagePersonaLife(usage.personas, events, adminUser)
		: { reservations: 0, tickets: 0, loans: 0 };
	const styleHistory = style
		? await seedStylePersonaHistory(style.personas, events, adminUser)
		: { reservations: 0, tickets: 0, notifications: 0 };
	const help = await seedHelp();
	const itemArticles = await seedItemArticles();
	const contractors = await seedContractors(adminUser.id);
	// After the stock, orders, disposals and contractors whose state opens them.
	const sourcedTasks = await seedSourcedTasks();
	const contacts = await seedContacts();
	// After the contacts: it writes notes and follow-ups on the Arts Center.
	const partyActivity = await seedPartyActivity(adminUser.id);
	const localResources = await seedLocalResources(adminUser.id);
	const incidents = await seedIncidents(adminUser, users[0]);
	const memberInvites = await seedMemberInvites(adminUser, users[0], users[1]);
	const inbox = await seedInbox(adminUser, users[0]);
	const dmCast =
		usage && directoryPersonas.seeker && directoryPersonas.leader && directoryPersonas.undecided
			? {
					jammer: usage.personas.get('seed-use-regular')!,
					jamPartner: usage.personas.get('seed-use-bandmate')!,
					recruiter: directoryPersonas.leader,
					optedOut: directoryPersonas.undecided,
					reporter: directoryPersonas.seeker,
					restricted: usage.personas.get('seed-use-restricted')!
				}
			: null;
	const directMessages = dmCast
		? await seedDirectMessages(dmCast, adminUser)
		: { threads: 0, blocks: 0, standings: 0 };
	const bandEnquiries = await seedBandEnquiries(bands, allUsers);
	// Bands and clubs alike: a shared thread is not specific to either, and the
	// member panel's group pages need one to show.
	// `groupLeaders` as well as `allUsers`: a club's owner is a leader persona,
	// and those are deliberately kept out of `allUsers`, so passing that alone
	// left every club's thread unseeded while the bands' filled in.
	const groupChats = await seedGroupChats([...bands, ...groups], [...allUsers, ...groupLeaders]);
	const flags = await seedContentFlags(allUsers, bands, bandEvents);
	const volunteerRoles = await seedVolunteerRoles();
	const roleBriefings = await seedRoleBriefings();
	// Profiles first, and everything downstream is seeded against the members who
	// actually finished onboarding. Hours or a shift signup belonging to somebody
	// with no profile would be invisible to them — /member/volunteer would bounce
	// them to /start before the page rendered.
	const volunteerProfiles = await seedVolunteerProfiles(allUsers, adminUser);
	const activeVolunteers = volunteerProfiles.active;
	const volunteerInterests = await seedVolunteerInterests(activeVolunteers, volunteerRoles);
	const certifications = await seedCertifications(allUsers, volunteerRoles);
	// After credits, bookings, bands, loans and clearances, so each row that
	// names one names a real one.
	const audit = await seedAuditLog(users, adminUser, {
		reservations,
		deskCert: certifications.deskCert
	});
	const workOrders = await seedWorkOrders(activeVolunteers, volunteerRoles, events);
	await seedEventLeadTasks(volunteerRoles, productions.rows, activeVolunteers);
	const equipmentReports = await seedEquipmentReports(
		users.slice(1, 4),
		adminUser.id,
		(volunteerRoles.find((r) => /repair/i.test(r.name)) ?? volunteerRoles[0])?.id
	);
	// After the shifts, which is new: half the completed signups get an hour log
	// pointing back at the shift that earned them.
	const crewIncidents = await seedCrewIncidentFiling(
		workOrders.completions ?? [],
		new Map(activeVolunteers.map((u: { id: string; name: string }) => [u.id, u.name]))
	);
	const volunteerHours = await seedVolunteerHours(
		activeVolunteers,
		volunteerRoles,
		workOrders.completions
	);
	// Last of the volunteer block — it grants against the certifications above and
	// schedules against the role catalog.
	const personas = await seedVolunteerPersonas(roles, volunteerRoles, certifications, adminUser);
	const dutyLists = await seedDutyLists(volunteerRoles, events, groups);
	// After the committees and the role catalog: the grant templates name both.
	const fundingWork = await seedFundingWork();
	// After the duty lists and the reservations both: it seeds a list of its own
	// and hangs work orders off bookings that already exist.
	const orientation = await seedOrientation(volunteerRoles, allUsers);
	// Needs only the role catalog. Kept out of `allUsers` like the volunteer
	// personas, so nothing that slices or indexes that array shifts under it.
	const sustainingPersonas = await seedSustainingPersonas(roles);
	const bannedPersona = await seedBannedPersona(roles, adminUser);
	const feeGatePersonas = await seedFeeGatePersonas(roles);
	const suggestions = await seedSuggestions(allUsers, adminUser, eq.restockAcquisitionId);
	// After the suggestions and community listings, whose upheld reports it appeals.
	const appeals = await seedModerationAppeals(allUsers, adminUser);
	// Needs the bands (one posts as itself) and the admin who hid one post.
	const classifieds = await seedClassifieds(allUsers, bands, adminUser);
	// Reads back the planned gear above and the low supplies the equipment seed set.
	const pledges = await seedWishlistPledges(allUsers.slice(-3));
	// Last: it attaches rows every seeder above it has already written, and reads
	// the committees, the suggestion it answers and the shows it groups.
	const projects = await seedProjects(events, adminUser.id);
	// After the projects it names: the seeded award and season pay for two of them.
	await seedFundedProjects();
	// After the committees and every show exist: Booking and Production on each show.
	const projectCommittees = await seedProjectCommittees();
	const maintenance = await seedMaintenanceSchedules(adminUser.id, users[0]?.id);
	// Needs the bands and somebody to have bought something. Writes real audio
	// into the local private bucket, so it is the one seeder that does I/O
	// outside D1 — see its header for why rows alone are not enough.
	const audio = await seedAudio(bands, allUsers, usage ? [usage.band] : []);
	// After the bands and their rosters: a rider is owned corner by corner, so it
	// reads the roster back rather than being handed one.
	const riders = await seedRiders(roles);
	// Straight after the rider, whose band and logins it reuses: one account
	// reaches both features, and the promote path has a real rider to aim at.
	const packing = await seedPacking(riders.structuredBandId);
	const market = await seedMarket(adminUser);
	// After the market and the volunteer roles: its host works the market's shift.
	const vendorHost = await seedVendorHost(roles, volunteerRoles, market);
	// After `seedAudio`, whose Connect accounts decide which band may sell (#1203).
	const bandSale = await seedBandTicketSale();
	// After the volunteer personas: the active one works tonight's door shift.
	const doorSales = await seedDoorSales(adminUser.id, 'seed-vol-active');
	// After the sustaining personas: a link per recipient and gifts on each (#3464).
	const membershipGifts = await seedMembershipGifts();
	// After orientation and groups: the member-wide roll reads both.
	const ballots = await seedBallots(groups, adminUser);
	// After every seeder that writes shifts: a task with both an assignee and a shift (#2518).
	const tasksAndShifts = await seedTasksAndShifts();
	// After every seeder that writes committee tasks (#2990).
	const positionTagged = await seedPositionTaggedTasks();
	// Last: its backfill reads every booking and orientation seeded above.
	const practiceSpace = await seedPracticeSpaceClearance(volunteerRoles);

	await db.run(sql`PRAGMA foreign_keys = ON`);

	const premiumBands = bands.filter(
		(b: any) => pendingSites.get(b.id)?.tier === 'premium' && !b.deletedAt
	);
	console.log('\nSeed complete:');
	console.log(`  ${allUsers.length} users (admin: admin@corvallismusic.org / password)`);
	console.log(`  ${roles.length} roles`);
	console.log(`  ${reservations.length} reservations`);
	console.log(`  ${events.length} CMC events`);
	console.log(`  ${venues.venues} venues, one of them ours`);
	console.log(
		`  ${partnerFeeds.feeds} partner calendar feeds, ${partnerFeeds.imported} imported shows`
	);
	console.log(`  ${sponsors.sponsors} sponsors, ${sponsors.placements} event placements`);
	console.log(`  ${grants.applications} grant applications to ${grants.funders} funders`);
	console.log(
		`  ${fundingWork.owners} grant and sponsorship projects owned, ${fundingWork.tasks} tasks on them`
	);
	console.log(
		`  ${contacts.organizations} more contacts (a partner, the press, two likely duplicates) and ${contacts.people} people with no organization`
	);
	console.log(
		`  ${partyActivity.notes} contact notes, ${partyActivity.tasks} follow-up tasks, ${partyActivity.threads} emails`
	);
	console.log(`  ${bands.length} bands (${premiumBands.length} premium, 1 solo act)`);
	console.log(`  ${groups.length} groups (clubs and committees)`);
	console.log(
		`  ${committeePositions.positions} committee positions, ${committeePositions.holders} holders (one shared, two vacant)`
	);
	console.log(`  ${positionTagged} committee tasks tagged for a position`);
	console.log(
		`  ${dutyLists.lists} duty lists (one on the show's own clock), ${dutyLists.workOrders} work orders applied to a show`
	);
	console.log(
		`  ${orientation.workOrders} orientation shifts, ${orientation.orientations} member orientations`
	);
	console.log(
		`  ${practiceSpace.holders} Practice space clearances; orientation role ${practiceSpace.orientationRoleId ?? 'unset'}`
	);
	console.log(
		`  ${tasksAndShifts.shifts} shifts, ${tasksAndShifts.assignees} task assignees, ${tasksAndShifts.taskHours} hour log naming a task`
	);
	console.log(`  ${externalActs.length} external acts (hidden, unowned)`);
	console.log(
		`  ${instructors.rows} instructors (3 active, 1 paused, 1 awaiting review, 1 sent back)` +
			` with ${instructors.lessons ?? 0} teaching bookings`
	);
	console.log(
		`  ${groupSessions.length} group sessions (${groupSessions.filter((e) => e.reservationId).length} holding the room)`
	);
	console.log(
		`  ${groupDocuments.length} group documents (${groupDocuments.filter((d) => d.deletedAt).length} removed)`
	);
	console.log(
		`  ${groupApplications.total} group applications (one per by_application group, plus committee: new, contacted, two-committee, declined, withdrawn)`
	);
	console.log(`  ${bandEvents.length} band events`);
	console.log(`  ${bandReservations.length} band reservations`);
	console.log(`  ${bandSites.size} band sites`);
	console.log(`  ${pageConfigs.length} band page configs with EPK data`);
	console.log(`  ${series.length} recurring series`);
	console.log(`  ${payments.length} payment records`);
	console.log(`  ${audit.entries} audit log entries (one purged account)`);
	console.log(`  ${financialEntries.length} financial entries`);
	console.log(`  ${spendingEntries} entries for purchases and show costs`);
	console.log(
		`  ${expenses.bills} monthly bills (fixed, varying, ended), ${expenses.expenses} expenses (paid by CMC, owed, reimbursed, gift, no charge, removed)`
	);
	console.log(`  ${tickets.length} tickets`);
	console.log(`  ${recapPhotos} recap photos on past shows`);
	console.log(`  ${rsvps.length} RSVPs`);
	console.log(`  ${notifications.length} notifications`);
	console.log(`  ${preferences.length} notification preferences`);
	console.log(
		`  ${marketing.audiences} audiences, ${marketing.subscribers} subscribers, ${marketing.campaigns} campaigns`
	);
	console.log(
		`  ${eq.categories} categories, ${eq.locations} locations, ${eq.items} items, ${eq.assets} units,\n` +
			`  ${eq.acquisitions} acquisitions, ${eq.orders} purchase orders, ${eq.movements} stock movements, ${eq.loans} loans`
	);
	console.log(
		`  ${help.categories} help categories, ${help.articles} help articles, ${itemArticles.links} linked to gear, ${roleBriefings.linked} role briefings`
	);
	console.log(
		`  ${contractors.contractors} contractors, ${contractors.jobs} contractor jobs (1 overdue, 1 unit at the shop, 1 lapsed certificate)`
	);
	console.log(
		`  ${localResources.categories} local resource categories, ${localResources.resources} listings (1 pending, 1 returned, 1 removed)`
	);
	console.log(
		`  ${equipmentReports.reports} equipment reports, ${equipmentReports.workOrders} tasks raised from them`
	);
	console.log(
		`  Tasks records opened: ${Object.entries(sourcedTasks)
			.map(([k, n]) => `${n} ${k}`)
			.join(', ')}`
	);
	console.log(
		`  ${incidents.incidents} incidents, ${incidents.notes} incident notes (1 member linked, 1 reopened, 1 with a task), ${crewIncidents.filings} crew filing awaiting review`
	);
	console.log(
		`  ${memberInvites.invites} invitations to join (pending from staff and a member, expired, revoked, accepted)`
	);
	console.log(`  ${directory.entries} directory entries, ${directory.tags} directory tags`);
	console.log(`  ${directoryPersonas.users} directory matching demo personas`);
	console.log(`  ${inbox.threads} inbox threads, ${inbox.messages} messages, ${inbox.notes} notes`);
	console.log(
		`  ${bandEnquiries.threads} band booking enquiries, ${bandEnquiries.messages} messages`
	);
	console.log(
		`  ${groupChats.threads} group chats, ${groupChats.messages} messages, ${groupChats.muted} muted`
	);
	console.log(
		`  ${directMessages.threads} direct conversations, ${directMessages.blocks} blocks, ${directMessages.standings} messaging standings, 1 member-set messaging preference`
	);
	console.log(`  ${flags.length} content flags`);
	console.log(`  ${appeals.pending} pending moderation appeals, ${appeals.decided} decided`);
	console.log(
		`  ${volunteerRoles.length} volunteer roles, ${volunteerProfiles.rows.length} volunteer profiles (${volunteerProfiles.blocked} awaiting review), ${volunteerHours.length} volunteer hour logs, ${volunteerInterests.length} role interests`
	);
	console.log(
		`  ${certifications.certs} certifications (${certifications.held} held), ${workOrders.shifts} shifts, ${workOrders.signups} signups, ${workOrders.feedback} feedback`
	);
	console.log(`  ${personas.users} volunteer demo personas`);
	console.log(`  ${sustainingPersonas.users} sustaining demo personas`);
	console.log(
		`  ${membershipGifts.gifts} membership gifts (pending, paid, paid with a subscription, refunded, 3 held by email, 1 of them reminded; 2 practice hours gifts, 1 held)`
	);
	console.log(`  ${bannedPersona.users} banned persona (banned@, cannot sign in)`);
	console.log(
		`  ${feeGatePersonas.users} outstanding-fee personas (fees-one@ and fees-two@ refused; counting from ${feeGatePersonas.cutoff})`
	);
	console.log(
		`  ${suggestions.total} suggestions (${suggestions.votes} votes, ${suggestions.pendingEdits} edit awaiting review)`
	);
	console.log(`  ${classifieds.posts} classifieds (every state, one posted as a band)`);
	console.log(`  ${pledges.pledges} wishlist pledges (2 open, 1 expired, 1 released, 1 fulfilled)`);
	console.log(
		`  ${projects.projects} projects (1 over budget, 1 answering a suggestion, 1 festival over ${projects.events} nights)`
	);
	console.log(`  ${projects.sections} task-list sections on the facility project (1 empty)`);
	console.log(
		`  ${projectCommittees} project committee rows (owners, and Booking and Production on each show)`
	);
	console.log(
		`  ${maintenance.schedules} recurring work schedules (1 overdue, 1 retired, 1 assigned, 1 a committee's, 2 renewals)`
	);
	console.log(
		`  ${productions.productions} productions covering every status, ${productions.withoutProduction} CMC shows deliberately without one`
	);
	console.log(
		`  ${runOfShow.slots} run-of-show sets — ${runOfShow.uncredited} on no poster, ${runOfShow.withoutTimes} with no downbeat yet`
	);
	console.log(
		`  ${actGuests.guests} act guests on one show — one checked in, one cancelled, one legacy comp with no act`
	);
	console.log(
		`  ${artifactRequests.requests} artifact requests, half overdue, two of them poster art from Maren Holt`
	);
	console.log(
		`  ${audio.releases} releases, ${audio.tracks} tracks (${Math.round(audio.bytes / 1024 / 1024)}MB of audio in R2), ` +
			`${audio.purchases} sales, ${audio.accounts} band Stripe accounts, ` +
			`${audio.radioEntries} radio entries`
	);
	console.log(
		`  ${riders.riders} tech riders — ${riders.structuredBand ?? '—'} (fits the room), ${riders.oversizedBand ?? '—'} (over it); ${riders.uploadBand ?? '—'} uploaded a PDF; ${riders.emptyBand ?? '—'} has nothing`
	);
	console.log(
		`  ${packing.items} packing rows on the same band — ${packing.packed} already in the van, ${packing.unassigned} nobody has yet, ${packing.settled} already on the rider`
	);
	console.log(
		`  ${market.markets} market days (one taking applications, one done), ${market.vendors} vendors in every status`
	);
	console.log(
		`  ${ballots.ballots} ballots (committee open, member-wide open with the admin on by override, two certified, one of them suggestion → ballot → project)`
	);
	console.log(
		bandSale
			? `  1 band gig on sale through the collective — ${bandSale.bandName}, /events/${bandSale.eventId}/tickets`
			: '  no band gig on sale — no premium band with payouts has an upcoming published gig'
	);
	console.log(
		`  1 show at the door tonight, 2 door sales in — /member/volunteer/door (event ${doorSales.eventId}; volunteer@corvallismusic.org works the door shift)`
	);
	console.log(
		vendorHost
			? `  1 vendor host on the Fall Makers Market — vendorhost@corvallismusic.org, /member/volunteer/markets/${vendorHost.eventId}`
			: '  no vendor host — the Vendor host role is missing'
	);
	console.log('\n  Tech rider demo logins (all `password`):');
	console.log('    rideradmin@corvallismusic.org   admin — can edit anyone’s corner');
	console.log('    ridermember@corvallismusic.org  member — own corner only');
	console.log('\n  Volunteer demo logins (all `password`):');
	console.log('    coordinator@corvallismusic.org  staff — every /staff/volunteer/** page');
	console.log('    volunteer@corvallismusic.org    active volunteer — /member/volunteer');
	console.log('    newcomer@corvallismusic.org     no profile — /member/volunteer/start');
	console.log('    minor@corvallismusic.org        blocked — /member/volunteer/blocked');
	console.log('\n  Sustaining demo logins (all `password`):');
	console.log('    sustaining@corvallismusic.org   active, mid-cycle — /member/membership');
	console.log('    cancelling@corvallismusic.org   ending at period end — resume path');
	console.log('    feecoverer@corvallismusic.org   covering fees — fee schedule');
	console.log('    lapsed@corvallismusic.org       former member — win-back CTA');
	console.log('\n  Directory matching demo logins (all `password`):');
	console.log('    seeker@corvallismusic.org       wants a band — matched bands on /member');
	console.log('    bandleader@corvallismusic.org   wants members — matched members on /member');
	console.log('    undecided@corvallismusic.org    no lookingFor — the empty state');

	console.log('\n  Group leader demo logins (all `password`, none of them staff):');
	for (const p of GROUP_LEADER_PERSONAS) {
		console.log(`    ${p.email.padEnd(31)} ${p.joinPolicy} group — /member/groups`);
	}
	console.log(
		`    ${GROUP_INVITEE_PERSONA.email.padEnd(31)} a pending invitation to accept — /member/groups`
	);

	console.log('\n  Solo-act demo login (`password`):');
	console.log(
		`    ${SOLO_ACT_LOGIN.email}    one-person act — /member/bands, /band/${SOLO_ACT_LOGIN.slug}`
	);
	console.log('\n  Usage demo logins (all `password`) — a job each, not a screen each:');
	for (const p of USAGE_PERSONAS) {
		console.log(`    ${p.email.padEnd(33)} ${p.job}`);
	}
	console.log(
		`    ${usageLife.reservations} bookings, ${usageLife.tickets} tickets, ${usageLife.loans} loans on regular@`
	);

	console.log('\n  Usage-style demo logins (all `password`) — how, not what:');
	for (const p of STYLE_PERSONAS) {
		console.log(`    ${p.email.padEnd(33)} ${p.style}`);
	}
	console.log(
		`    ${styleHistory.reservations} bookings, ${styleHistory.tickets} tickets, ${styleHistory.notifications} notifications between them`
	);

	console.log('\n  External act self-service (no login — the token is the whole of it):');
	console.log(`    /act/${SEED_ACT_SHEET_TOKEN}   Sawtooth Rivals — contact sheet + tech rider`);

	// The room holds one booking at a time and eight modules book it, so the
	// invariant is asserted rather than assumed (#966).
	const clashes = await findRoomConflicts();
	if (clashes.length > 0) {
		console.warn(`\n  ⚠ ${clashes.length} overlapping reservation(s) — the room is one room:`);
		for (const c of clashes.slice(0, 5)) {
			console.warn(`    ${c.at.toISOString()}  ${c.a}  vs  ${c.b}`);
		}
	}

	console.log('\n  Volunteer deep links:');
	console.log('    /member/volunteer/feedback/seed-vol-signup-feedback');
	console.log('    /member/volunteer/shifts/seed-vol-signup-door   (checklist + door list)');
	console.log('    /staff/tasks/seed-vol-shift-cancelled');

	console.log('\n  Premium band pages available at:');
	for (const b of premiumBands) {
		console.log(`    http://localhost:5173/?__band_subdomain=${b.slug}`);
	}

	// Reads every balance and ledger the seeders above wrote.
	await seedOpeningBalances();

	await dispose();
}
main().catch((err) => {
	console.error(err);
	process.exit(1);
});
