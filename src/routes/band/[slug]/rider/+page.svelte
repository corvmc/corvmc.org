<script lang="ts">
	import { m as msg } from '#lib/paraglide/messages.js';
	import { ParaglideMessage } from '@inlang/paraglide-js-svelte';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import DefinitionList from '#lib/components/ui/DefinitionList/DefinitionList.svelte';
	import Fact from '#lib/components/ui/DefinitionList/Fact.svelte';
	import StatCard from '#lib/components/ui/StatCard.svelte';
	import StatGrid from '#lib/components/ui/StatGrid.svelte';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Form from '#lib/components/ui/Form/Form.svelte';
	import { Field } from '#lib/components/ui/Form/index.js';
	import SubmitButton from '#lib/components/ui/Form/SubmitButton.svelte';
	import PromoteToRider from '#lib/components/band/PromoteToRider.svelte';
	import RiderCorner from '#lib/components/rider/RiderCorner.svelte';
	import RiderUploads from '#lib/components/rider/RiderUploads.svelte';
	import StagePlot from '#lib/components/rider/StagePlot.svelte';
	import StageNeedsForm from '#lib/components/rider/StageNeedsForm.svelte';
	import {
		getBandRiderPage,
		saveRiderDetails,
		saveRiderPlacements
	} from '#lib/remote/rider.remote.js';
	import Button from '#lib/components/ui/Button.svelte';
	import TabBar from '#lib/components/ui/TabBar.svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { withQuery } from '#lib/utils/with-query.js';
	import { riderDocFromSlug, riderDocuments } from '#lib/utils/rider-documents.js';
	import {
		riderDocumentKeys,
		riderDocumentLabels,
		riderDocumentSlugs,
		riderMonitorFormatOptions,
		riderSeatKinds,
		RIDER_NOTES_MAX,
		type RiderDocKey,
		type RiderDocState
	} from '#lib/config.js';
	import type { RiderElementRowState } from '#lib/types/rider.js';
	import { getBandLayoutContext } from '../layout-context';

	/**
	 * The band's tech rider: what it needs on stage, and who answers for each
	 * bit of it.
	 *
	 * **Every member gets this page, not just owners and admins** — it is the one
	 * band-panel route that is not role-gated, because the whole premise is that
	 * the person who knows what their amp needs is the person who owns the amp.
	 * A member edits their own corner and reads everyone else's; an owner or
	 * admin edits any of them.
	 *
	 * Read above the awaited query: a declaration after a top-level await is
	 * async-gated, which would compile every `fields.X.as()` into an async
	 * derived.
	 */
	const detailFields = saveRiderDetails.fields;
	const placementFields = saveRiderPlacements.fields;

	const bandLayout = getBandLayoutContext();
	const layout = $derived(bandLayout.current);

	// One load-bearing query. Fanning several out of a component is what
	// `custom/no-concurrent-remote-queries` forbids, and past kit 2.64 it stops
	// the page rendering at all.
	const data = $derived(await getBandRiderPage(layout.band.id));

	const rider = $derived(data.rider);
	const roster = $derived(data.roster);

	// Seats are set on the stage plot tab; the input list editor never holds them.
	const isSeat = (kind: string) => (riderSeatKinds as readonly string[]).includes(kind);

	/** The server's rows as the editor holds them: a client id, no channel numbers. */
	function toRows(userId: string | null): RiderElementRowState[] {
		return rider.elements
			.filter((el) => el.userId === userId && !isSeat(el.kind))
			.map((el) => ({
				rowId: el.id,
				kind: el.kind,
				label: el.label,
				providedBy: el.providedBy,
				notes: el.notes ?? '',
				inputs: el.inputs.map((input) => ({
					rowId: input.id,
					label: input.label,
					source: input.source,
					providedBy: input.providedBy,
					micPref: input.micPref ?? '',
					phantom: input.phantom,
					stand: input.stand,
					monitorMixUserId: input.monitorMixUserId ?? '',
					notes: input.notes ?? ''
				}))
			}));
	}

	/** Everyone but the viewer, so their own corner can head the page. */
	const others = $derived(roster.filter((m) => m.userId !== data.viewerId));
	const mine = $derived(roster.find((m) => m.userId === data.viewerId) ?? null);

	const contactOptions = $derived([
		{ value: '', label: msg.band_nobody_yet_label() },
		...roster.map((m) => ({ value: m.userId, label: m.name }))
	]);

	/**
	 * A version stamp for `{#key}`. The corners hold a working copy in local
	 * state, so they are remounted when the server's answer actually changes
	 * rather than re-seeded under somebody's hands mid-edit.
	 */
	const stamp = $derived(rider.updatedAt?.getTime() ?? 0);

	/**
	 * The room's own limit, and whether this rider is over it.
	 *
	 * A note rather than a refusal: plenty of rooms sub-mix a kit, and which
	 * inputs get combined is the house engineer's call. Saying it here is the
	 * "flag what the room cannot do" half of the Production user story, and the
	 * point is that it is found on the page rather than at load-in.
	 */
	const overCapacity = $derived(
		data.consoleChannels > 0 && rider.channelCount > data.consoleChannels
	);

	/**
	 * The stage, as the plot needs it: every element, plus whether this viewer may
	 * move each one. Monitors included — a wedge is exactly the sort of thing a
	 * plot exists to show the position of.
	 */
	const plotItems = $derived(
		rider.elements.map((el) => ({
			id: el.id,
			label: el.label,
			kind: el.kind,
			ownerName: el.ownerName,
			x: el.x,
			y: el.y,
			outlets: el.outlets,
			movable: data.canManage || (!!el.userId && el.userId === data.viewerId)
		}))
	);

	/** Whose chair and music stand the viewer may set: their own, or anyone's as an admin. */
	const stageNeedsMembers = $derived(
		roster.filter((m) => data.canManage || m.userId === data.viewerId)
	);
	const hasSeat = (userId: string, kind: 'chair' | 'music_stand') =>
		rider.elements.some((el) => el.userId === userId && el.kind === kind);

	const canPlaceAny = $derived(plotItems.some((i) => i.movable));

	/**
	 * How far along each document is: the same answer the staff riders card gives,
	 * from the one function, over what this page already holds.
	 */
	const documents = $derived(
		riderDocuments({
			channels: rider.channelCount,
			elements: rider.elements.length,
			placed: rider.elements.filter((el) => el.x !== null && el.y !== null).length,
			techContact: rider.techContactUserId !== null,
			riderFiles: data.uploads.filter((u) => u.slot === 'rider').length,
			plotFiles: data.uploads.filter((u) => u.slot === 'stage_plot').length
		})
	);

	/**
	 * One tab per document, in the URL so a link can land on one (`?tab=stage-plot`).
	 * The input list is the default, so the bare address names it.
	 */
	const tab = $derived(riderDocFromSlug(page.url.searchParams.get('tab')) ?? 'inputList');

	/** The print page for one document, which is the whole rider when none is named. */
	const printHref = (key?: RiderDocKey) =>
		withQuery(
			resolve('/band/[slug]/rider/list', { slug: layout.band.slug }),
			key ? `doc=${riderDocumentSlugs[key]}` : ''
		);

	const printLabels: Record<RiderDocKey, () => string> = {
		inputList: () => msg.band_slug_rider_print_input_list_label(),
		stagePlot: () => msg.band_slug_rider_print_stage_plot_label(),
		details: () => msg.band_slug_rider_print_details_label()
	};

	const statusLabels: Record<RiderDocState, () => string> = {
		done: () => msg.band_slug_rider_doc_done_label(),
		started: () => msg.band_slug_rider_doc_started_label(),
		missing: () => msg.band_slug_rider_doc_missing_label()
	};

	const tabs = $derived(
		riderDocumentKeys.map((key) => ({
			key,
			label: riderDocumentLabels[key],
			badge: statusLabels[documents[key]](),
			href: withQuery(
				resolve('/band/[slug]/rider', { slug: layout.band.slug }),
				key === 'inputList' ? '' : `tab=${riderDocumentSlugs[key]}`
			)
		}))
	);

	function refresh() {
		void getBandRiderPage(layout.band.id).refresh();
	}
</script>

<PageHeader
	width="3xl"
	title={msg.band_tech_rider_title()}
	subtitle={msg.band_slug_rider_what_needs_stage_body({ name: layout.band.name })}
	documentTitle={msg.band_slug_rider_document_title({ name: layout.band.name })}
>
	<Button href={printHref()} variant="ghost" size="sm">
		{msg.band_slug_rider_print_rider_label()}
	</Button>
</PageHeader>

<PageContent width="3xl">
	{#if data.isStaffViewer}
		<Alert type="info" class="mb-4">
			{msg.band_slug_rider_re_reading_as_staff_only_body()}
		</Alert>
	{/if}

	<TabBar {tabs} active={tab} class="mb-6" />

	<div class="mb-4 flex justify-end">
		<Button href={printHref(tab)} variant="ghost" size="sm">{printLabels[tab]()}</Button>
	</div>

	{#if tab === 'inputList'}
		{#if overCapacity}
			<Alert type="warning" class="mb-4">
				<ParaglideMessage
					message={msg.band_slug_rider_rider_asks_channels_room_s_body}
					inputs={{ channelCount: rider.channelCount, consoleChannels: data.consoleChannels }}
				>
					{#snippet strong({ children })}<strong>{@render children?.()}</strong>{/snippet}
				</ParaglideMessage>
			</Alert>
		{/if}

		<StatGrid cols={4} class="mb-6">
			<StatCard title={msg.band_channels_title()} value={rider.channelCount} size="sm" />
			<StatCard title={msg.band_need_48v_title()} value={rider.phantomCount} size="sm" />
			<StatCard title={msg.band_monitor_mixes_title()} value={rider.monitorMixCount} size="sm" />
			<StatCard
				title={msg.band_slug_rider_needed_from_cmc_title()}
				value={rider.venueProvidedCount}
				size="sm"
			/>
		</StatGrid>

		<div class="space-y-6">
			{#key stamp}
				<!--
				Only for somebody actually on the roster. A staffer reading a band's
				rider has no corner of their own, and rendering them an empty "Your
				gear" card invited them to fill in gear for a band they are not in.
			-->
				{#if mine}
					{#if toRows(data.viewerId).length === 0}
						<Alert type="info">
							{msg.band_slug_rider_start_packing_list_body()}
							{#snippet action()}
								<Button
									href={resolve('/band/[slug]/packing', { slug: layout.band.slug })}
									variant="ghost"
									size="sm"
								>
									{msg.band_slug_rider_open_packing_list_label()}
								</Button>
							{/snippet}
						</Alert>
					{/if}

					<PromoteToRider
						bandId={data.bandId}
						items={data.packingItems}
						viewerId={data.viewerId}
						onpromoted={refresh}
					/>

					<RiderCorner
						bandId={data.bandId}
						ownerUserId={data.viewerId}
						title={msg.band_gear_title()}
						subtitle={msg.band_slug_rider_what_bring_what_needs_plugged_body()}
						initial={toRows(data.viewerId)}
						{roster}
						mine
						canEdit
						onsaved={refresh}
					/>
				{/if}

				{#each others as member (member.userId)}
					{@const rows = toRows(member.userId)}
					{#if rows.length > 0 || data.canManage}
						<RiderCorner
							bandId={data.bandId}
							ownerUserId={member.userId}
							title={member.name}
							subtitle={data.canManage
								? msg.band_slug_rider_can_edit_as_admin_but_body()
								: undefined}
							initial={rows}
							{roster}
							canEdit={data.canManage}
							onsaved={refresh}
						/>
					{/if}
				{/each}

				{#if toRows(null).length > 0 || data.canManage}
					<RiderCorner
						bandId={data.bandId}
						ownerUserId={null}
						title={msg.band_slug_rider_band_s_own_gear_title()}
						subtitle={msg.band_slug_rider_shared_kit_belongs_nobody_particular_body()}
						initial={toRows(null)}
						{roster}
						canEdit={data.canManage}
						onsaved={refresh}
					/>
				{/if}
			{/key}
		</div>
	{:else if tab === 'stagePlot'}
		<div class="space-y-6">
			{#if stageNeedsMembers.length > 0}
				<InfoCard title={msg.band_slug_rider_stage_needs_title()}>
					<p class="mb-3 text-xs text-base-content/60">
						{msg.band_slug_rider_stage_needs_body()}
					</p>
					<div class="space-y-3">
						{#key stamp}
							{#each stageNeedsMembers as member (member.userId)}
								<StageNeedsForm
									bandId={data.bandId}
									userId={member.userId}
									name={member.name}
									chair={hasSeat(member.userId, 'chair')}
									musicStand={hasSeat(member.userId, 'music_stand')}
									onsaved={refresh}
								/>
							{/each}
						{/key}
					</div>
				</InfoCard>
			{/if}

			<InfoCard title={msg.band_stage_plot_title()}>
				<p class="mb-3 text-xs text-base-content/60">
					{msg.band_slug_rider_where_everything_stands_drag_use_text()}
				</p>
				<Form
					remote={saveRiderPlacements}
					guard
					successToast={msg.band_slug_rider_stage_plot_saved_toast()}
					onsuccess={refresh}
					class="space-y-3"
				>
					<input {...placementFields.bandId.as('hidden', data.bandId)} />
					<StagePlot items={plotItems} field={placementFields.placements} readonly={!canPlaceAny} />
					{#if canPlaceAny}
						<div class="flex justify-end">
							<SubmitButton label={msg.band_slug_rider_save_plot_label()} />
						</div>
					{/if}
				</Form>
			</InfoCard>
		</div>
	{:else}
		<div class="space-y-6">
			<InfoCard title={msg.band_slug_rider_rest_rider_title()}>
				{#if data.canManage}
					<Form
						remote={saveRiderDetails}
						guard
						successToast={msg.band_saved_toast()}
						onsuccess={refresh}
						class="space-y-4"
					>
						<input {...detailFields.bandId.as('hidden', data.bandId)} />
						<div class="grid gap-4 md:grid-cols-2">
							<Field
								field={detailFields.techContactUserId}
								type="select"
								label={msg.band_slug_rider_who_engineer_should_call_label()}
								options={contactOptions}
								value={rider.techContactUserId ?? ''}
								description={msg.band_slug_rider_every_rider_guide_asks_one_body()}
							/>
							<Field
								field={detailFields.monitorFormat}
								type="select"
								label={msg.band_monitors_label()}
								options={[
									{ value: '', label: msg.band_slug_rider_no_preference_label() },
									...riderMonitorFormatOptions
								]}
								value={rider.monitorFormat ?? ''}
							/>
						</div>
						<Field
							field={detailFields.notes}
							type="textarea"
							label={msg.band_slug_rider_anything_else_label()}
							value={rider.notes ?? ''}
							maxlength={RIDER_NOTES_MAX}
							description={msg.band_slug_rider_power_load_anything_not_piece_body()}
						/>
						<div class="flex justify-end"><SubmitButton label={msg.band_save_label()} /></div>
					</Form>
				{:else}
					<DefinitionList>
						<Fact label={msg.band_slug_rider_who_engineer_should_call_label()}>
							{roster.find((m) => m.userId === rider.techContactUserId)?.name ??
								msg.band_nobody_yet_text()}
						</Fact>
						{#if rider.notes}
							<Fact label={msg.band_notes_label()} class="whitespace-pre-line">{rider.notes}</Fact>
						{/if}
					</DefinitionList>
				{/if}
			</InfoCard>

			<InfoCard title={msg.band_slug_rider_hand_over_one_already_have_title()}>
				<p class="mb-4 text-xs text-base-content/60">
					{msg.band_slug_rider_filling_list_above_not_compulsory_text()}
				</p>
				<RiderUploads
					bandId={data.bandId}
					uploads={data.uploads}
					canManage={data.canManage}
					onchanged={refresh}
				/>
			</InfoCard>
		</div>
	{/if}
</PageContent>
