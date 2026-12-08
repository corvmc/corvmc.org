<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import CardTitle from '#lib/components/ui/Card/CardTitle.svelte';
	import GrantCertificationAction from './GrantCertificationAction.svelte';
	import {
		getUserVolunteerProfile,
		getUserShifts,
		getUserHourLogs,
		getMemberCertifications,
		revokeCertification
	} from '#lib/remote/volunteer.remote.js';
	import { getUserPage } from '#lib/remote/users.remote.js';
	import { RelatedList } from '#lib/components/ui/entity/index.js';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import Table from '#lib/components/ui/Table.svelte';
	import StatusBadge from '#lib/components/ui/StatusBadge.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Action from '#lib/components/ui/Action.svelte';
	import FormField from '#lib/components/ui/Form/FormField.svelte';
	import DefinitionList from '#lib/components/ui/DefinitionList/DefinitionList.svelte';
	import Fact from '#lib/components/ui/DefinitionList/Fact.svelte';
	import { rowLink } from '#lib/actions/row-link.js';
	import { resolve } from '$app/paths';
	import { formatVolunteerHours } from '#lib/config.js';
	import { formatDateShortYear } from '#lib/utils/format.js';
	import { Latest } from '#lib/latest.svelte.js';
	import { errorMessage } from '#lib/error-message.js';

	let { id }: { id: string } = $props();

	// The scoreboard and the needs-attention list read off the overview query, so
	// granting or revoking has to invalidate it as well as the card's own data —
	// otherwise the badge keeps claiming an expired clearance that just went.
	function refreshCertifications() {
		void getMemberCertifications(id).refresh();
		void getUserPage(id).refresh();
	}

	// Not `{#await}`: a refresh would re-pend it and unmount an open Grant or
	// Revoke modal (#2356).
	const certifications = new Latest(() => getMemberCertifications(id));
	const loaded = $derived(
		certifications.current ?? (await getMemberCertifications(id).catch(() => undefined))
	);
</script>

<RelatedList
	title={m.staff_members_id_panels_volunteer_panel_volunteer_profile_title()}
	result={getUserVolunteerProfile(id)}
>
	{#snippet children(data)}
		{#if !data.profile}
			<EmptyState
				title={m.staff_members_id_panels_volunteer_panel_not_volunteer_title()}
				description={m.staff_members_id_panels_volunteer_panel_member_has_never_com_body()}
			/>
		{:else}
			{#if data.profile.status === 'blocked'}
				<Alert type="warning" class="mb-3">
					{m.staff_members_id_panels_volunteer_panel_signup_blocked_under_body()}
				</Alert>
			{/if}
			<DefinitionList>
				<Fact label={m.staff_members_id_panels_volunteer_panel_name_file_label()}>
					{data.profile.firstName}
					{data.profile.lastName}
				</Fact>

				<Fact label={m.staff_status_label()}>
					<StatusBadge status={data.profile.status} label />
				</Fact>

				<Fact label={m.staff_members_id_panels_volunteer_panel_age_label()}>
					{data.profile.isAdult
						? m.staff_members_id_panels_volunteer_panel_adult_text()
						: m.staff_members_id_panels_volunteer_panel_under_18_text()}
				</Fact>

				<Fact label={m.staff_hours_label()}>
					{m.staff_members_id_panels_volunteer_panel_approved_year_text({
						formatVolunteerHours: formatVolunteerHours(data.summary.approvedMinutes),
						formatVolunteerHours2: formatVolunteerHours(data.summary.approvedMinutesThisYear)
					})}
					{#if data.summary.pendingMinutes > 0}
						· <span class="text-warning">
							{m.staff_members_id_panels_volunteer_panel_pending_text({
								formatVolunteerHours: formatVolunteerHours(data.summary.pendingMinutes)
							})}
						</span>
					{/if}
				</Fact>

				<!--
					Written on the member's own interests form and, until now, read back only
					into that same form (docs/reports/volunteer-workflow-findings.md#a6).
					Always rendered, never hidden when unset: "they didn't say" and "this page
					doesn't track that" have to look different.
				-->
				<Fact label={m.staff_when_they_can_help_label()}>
					{#if data.profile.availability}
						{data.profile.availability}
					{:else}
						<span class="text-muted">
							{m.staff_members_id_panels_volunteer_panel_not_given_text()}
						</span>
					{/if}
				</Fact>

				<Fact
					label={m.staff_members_id_panels_volunteer_panel_interested_label()}
					class="flex flex-wrap gap-1"
				>
					{#each data.interests as i (i.roleId)}
						<a href={resolve(`staff/volunteer/roles/${i.roleId}`)}>
							<Badge size="sm">{i.roleName}</Badge>
						</a>
					{:else}
						<span class="opacity-60">
							{m.staff_members_id_panels_volunteer_panel_no_roles_picked_text()}
						</span>
					{/each}
				</Fact>
			</DefinitionList>
		{/if}
	{/snippet}
</RelatedList>

<!--
	Clearances. Revoke rather than delete is the normal way to end one: the
	window it covered stays answerable, which is the entire reason the table is
	append-only. A renewal is a second Grant, not an edit. Keep these Actions
	outside the profile <Form>: inside it their triggers submit the account.
-->
{#if loaded}
	{@const held = loaded.records}
	{@const through = loaded.clearedThrough}
	<InfoCard title={m.staff_members_id_panels_volunteer_panel_certifications_title()}>
		{#snippet header(title: string)}
			<div class="flex items-center justify-between gap-2">
				<CardTitle>{title}</CardTitle>
				<GrantCertificationAction userId={id} onsuccess={refreshCertifications} />
			</div>
		{/snippet}

		{#if through}
			<div class="mb-3" data-testid="cleared-through-band">
				<div class="font-medium">
					{m.staff_clearance_cleared_through_text({ band: through.groupName })}
				</div>
				<div class="text-subtle">
					{m.staff_clearance_bandmate_holds_text({ name: through.bandmateName })}
				</div>
			</div>
		{/if}
		{#if held.length === 0}
			<EmptyState
				title={m.staff_members_id_panels_volunteer_panel_nothing_record_title()}
				description={m.staff_members_id_panels_volunteer_panel_no_clearances_grante_body()}
			/>
		{:else}
			<ul class="flex flex-col gap-3">
				{#each held as record (record.id)}
					<li class="flex items-start justify-between gap-3">
						<div class="min-w-0">
							<div class="flex flex-wrap items-center gap-2">
								<span class="font-medium">{record.certificationName}</span>
								<StatusBadge status={record.state} label />
							</div>
							<div class="text-subtle">
								{m.staff_clearance_granted_text({
									date: formatDateShortYear(record.grantedAt)
								})}{#if record.grantedByName}{m.staff_clearance_granted_by_text({
										name: record.grantedByName
									})}{/if}{record.expiresAt
									? m.staff_clearance_expires_text({ date: formatDateShortYear(record.expiresAt) })
									: m.staff_clearance_no_expiry_text()}
							</div>
							{#if record.reference}
								<div class="text-subtle">#{record.reference}</div>
							{/if}
							{#if record.revokedReason}
								<div class="text-xs text-error">
									{m.staff_members_id_panels_volunteer_panel_revoked_text({
										revokedReason: record.revokedReason
									})}
								</div>
							{/if}
						</div>

						{#if !record.revokedAt}
							<Action
								action={revokeCertification.for(record.id)}
								label={m.staff_revoke_label()}
								variant="ghost"
								size="xs"
								class="text-error"
								modalTitle={m.staff_members_id_panels_volunteer_panel_modal_title({
									certificationName: record.certificationName
								})}
								submitLabel={m.staff_revoke_label()}
								submitVariant="error"
								successToast={m.staff_members_id_panels_volunteer_panel_success_toast()}
								onsuccess={refreshCertifications}
							>
								{#snippet form()}
									<input
										{...revokeCertification.for(record.id).fields.id.as('hidden', record.id)}
									/>
									<input {...revokeCertification.for(record.id).fields.userId.as('hidden', id)} />
									<p class="text-sm">
										{m.staff_members_id_panels_volunteer_panel_record_stays_period_text()}
									</p>
									<FormField
										field={revokeCertification.for(record.id).fields.reason}
										label={m.staff_why_label()}
										type="textarea"
										description={m.staff_members_id_panels_volunteer_panel_shown_staff_page_mos_body()}
									/>
								{/snippet}
							</Action>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</InfoCard>
{:else if certifications.error}
	<Alert type="warning" reset={() => void getMemberCertifications(id).refresh()}>
		{m.ui_load_failed_body({ error: errorMessage(certifications.error.e) })}
	</Alert>
{/if}

<RelatedList
	title={m.staff_members_id_panels_volunteer_panel_shifts_title()}
	result={getUserShifts(id)}
>
	{#snippet children(shifts)}
		{#if shifts.length === 0}
			<EmptyState
				title={m.staff_members_id_panels_volunteer_panel_no_shifts_title()}
				description={m.staff_members_id_panels_volunteer_panel_member_has_never_cla_body()}
			/>
		{:else}
			<Table>
				{#snippet head()}
					<th class="w-px"><span class="sr-only">{m.staff_status_label()}</span></th>
					<th>{m.staff_role_label()}</th>
					<th class="col-extra">{m.staff_date_label()}</th>
				{/snippet}
				{#each shifts as s (s.signupId)}
					<tr class="hover" use:rowLink={resolve(`staff/tasks/${s.shiftId}`)}>
						<td class="w-px"><StatusBadge status={s.status} /></td>
						<td class="cell-primary">
							<a class="font-medium" href={resolve(`staff/tasks/${s.shiftId}`)}>
								{s.roleName}
							</a>
							{#if s.shiftCancelledAt}
								<div class="text-muted">
									{m.staff_members_id_panels_volunteer_panel_shift_was_cancelled_text()}
								</div>
							{/if}
						</td>
						<td class="col-extra whitespace-nowrap">
							{s.startsAt
								? formatDateShortYear(s.startsAt)
								: m.staff_members_id_panels_volunteer_panel_unscheduled_text()}
						</td>
					</tr>
				{/each}
			</Table>
		{/if}
	{/snippet}
</RelatedList>

<RelatedList
	title={m.staff_members_id_panels_volunteer_panel_hour_logs_title()}
	result={getUserHourLogs(id)}
>
	{#snippet children(logs)}
		{#if logs.length === 0}
			<EmptyState
				title={m.staff_members_id_panels_volunteer_panel_no_hours_logged_title()}
				description={m.staff_members_id_panels_volunteer_panel_member_has_never_sub_body()}
			/>
		{:else}
			{#if logs.length > 10}
				<p class="mb-3 text-muted">
					{m.staff_members_id_panels_volunteer_panel_showing_10_most_rece_text({
						length: logs.length
					})}
				</p>
			{/if}
			<Table>
				{#snippet head()}
					<th class="w-px"><span class="sr-only">{m.staff_status_label()}</span></th>
					<th>{m.staff_role_label()}</th>
					<th class="cell-num">{m.staff_hours_label()}</th>
					<th class="col-extra">{m.staff_worked_label()}</th>
				{/snippet}
				{#each logs.slice(0, 10) as log (log.id)}
					<tr class="hover">
						<td class="w-px"><StatusBadge status={log.status} /></td>
						<td class="cell-primary">
							<div class="font-medium">{log.roleName}</div>
							<div class="text-muted">{log.description}</div>
						</td>
						<td class="cell-num">{formatVolunteerHours(log.minutes)}</td>
						<td class="col-extra whitespace-nowrap">{formatDateShortYear(log.workedOn)}</td>
					</tr>
				{/each}
			</Table>
		{/if}
	{/snippet}
</RelatedList>
