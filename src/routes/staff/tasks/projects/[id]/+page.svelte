<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ParaglideMessage } from '@inlang/paraglide-js-svelte';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import DefinitionList from '#lib/components/ui/DefinitionList/DefinitionList.svelte';
	import Fact from '#lib/components/ui/DefinitionList/Fact.svelte';
	import { EntityChip } from '#lib/components/ui/entity/index.js';
	import Action from '#lib/components/ui/Action.svelte';
	import { Field, MoneyField } from '#lib/components/ui/Form/index.js';
	import BallotLine from '#lib/components/ballot/BallotLine.svelte';
	import CreateBallotAction from '#lib/components/ballot/CreateBallotAction.svelte';
	import {
		getProjectDetail,
		updateProjectForm,
		setProjectStatusForm,
		applyDutyListToProjectForm,
		getProjectActivity
	} from '#lib/remote/projects.remote.js';
	import {
		isProjectArchived,
		projectArchiveOutcomeOptions,
		PROJECT_UNARCHIVED_STATUS,
		surfaces
	} from '#lib/config.js';
	import { formatDateShort } from '#lib/utils/format.js';
	import { resolve } from '$app/paths';
	import { withQuery } from '#lib/utils/with-query.js';
	import { IconCheck } from '@tabler/icons-svelte';
	import ActivityCard from '#lib/components/project/ActivityCard.svelte';
	import TaskCatalogue from '#lib/components/task/TaskCatalogue.svelte';
	import RelatedShifts from '#lib/components/volunteer/RelatedShifts.svelte';
	import TaskGraph from './TaskGraph.svelte';
	import { asDateValue } from './date-value';
	import { toastWarnings } from '#lib/utils/toast-warnings.js';
	import { routeParams } from '#lib/route-params.svelte.js';

	const params = routeParams('id');
	// Above the await: the graph's section binds it.
	let graphOpen = $state(false);

	/**
	 * What only a project has: description, budget and burn, committees and
	 * dates (#2625). Its tasks are the Tasks table, filtered to it. Its own
	 * fields change only through Edit project; they reach further than a task.
	 */
	const data = $derived(await getProjectDetail(params.id));
	const project = $derived(data.project);
	const origin = $derived(data.origin);
	const progress = $derived(data.progress);

	const editFields = updateProjectForm.fields;
	const statusFields = setProjectStatusForm.fields;
	const archiveForm = setProjectStatusForm.for('archive');
	const applyFields = applyDutyListToProjectForm.fields;
	const dutyListOptions = $derived(data.dutyLists.map((l) => ({ value: l.id, label: l.name })));
	const committeeOptions = $derived(data.committees.map((c) => ({ value: c.id, label: c.name })));
	const suggestionOptions = $derived(
		data.suggestions.map((s) => ({ value: s.id, label: s.title }))
	);
	const family = $derived(data.family);
	const parentOptions = $derived(family.parentOptions.map((p) => ({ value: p.id, label: p.name })));
	const owner = $derived(data.projectCommittees.find((c) => c.role === 'owner') ?? null);
	const committeeNames = $derived(data.projectCommittees.map((c) => c.name).join(', '));
</script>

<PageHeader
	title={project.name}
	subtitle={committeeNames || m.staff_projects_id_subtitle_body()}
	sticky={false}
	menuLabel={m.staff_projects_id_menu_label()}
>
	{#if data.showId}
		<Button
			variant="default"
			href={withQuery(resolve(`staff/events/${data.showId}`), 'tab=production')}
		>
			{m.staff_production_label()}
		</Button>
	{/if}
	<Button variant="default" href={resolve(`staff/tasks/projects/${project.id}/budget`)}>
		{m.staff_budget_label()}
	</Button>
	{#if dutyListOptions.length > 0}
		<Action
			action={applyDutyListToProjectForm}
			label={m.staff_apply_template_label()}
			variant="default"
			modalTitle={m.staff_projects_id_apply_template_title({ name: project.name })}
			submitLabel={m.staff_apply_label()}
			successToast={m.staff_projects_id_tasks_created_toast()}
			onsuccess={toastWarnings}
		>
			{#snippet form()}
				<input {...applyFields.projectId.as('hidden', project.id)} />
				<Field
					field={applyFields.dutyListId}
					type="select"
					label={m.staff_template_label()}
					options={dutyListOptions}
				/>
				<Field
					field={applyFields.reason}
					type="text"
					label={m.staff_reason_if_applying_again_label()}
				/>
			{/snippet}
		</Action>
	{/if}

	{#snippet primary()}
		<Action
			action={updateProjectForm}
			label={m.staff_projects_id_edit_project_label()}
			modalTitle={m.staff_projects_id_edit_project_title()}
			successToast={m.staff_saved_toast()}
		>
			{#snippet form()}
				<input {...editFields.id.as('hidden', project.id)} />
				<Field
					field={editFields.name}
					type="text"
					label={m.staff_name_label()}
					value={project.name}
				/>
				<Field
					field={editFields.description}
					type="textarea"
					label={m.staff_description_label()}
					value={project.description ?? ''}
				/>
				<Field
					field={editFields.groupId}
					type="select"
					label={m.staff_owning_committee_label()}
					placeholder={m.ui_none_placeholder()}
					options={committeeOptions}
					value={owner?.groupId ?? ''}
				/>
				<Field
					field={editFields.suggestionId}
					type="select"
					label={m.staff_projects_id_answers_suggestion_label()}
					placeholder={m.ui_none_placeholder()}
					options={suggestionOptions}
					value={project.suggestionId ?? ''}
					description={m.staff_projects_id_one_project_per_suggestion_its_body()}
				/>
				<MoneyField
					field={editFields.budgetCents}
					label={m.staff_budget_label()}
					value={project.budgetCents}
				/>
				{#if family.children.length === 0}
					<Field
						field={editFields.parentProjectId}
						type="select"
						label={m.staff_projects_id_parent_project_label()}
						placeholder={m.ui_none_placeholder()}
						options={parentOptions}
						value={project.parentProjectId ?? ''}
						description={m.staff_projects_id_parent_project_body()}
					/>
				{/if}
				<Field
					field={editFields.startsAt}
					type="date"
					label={m.staff_starts_label()}
					value={asDateValue(project.startsAt)}
				/>
				<Field
					field={editFields.endsAt}
					type="date"
					label={m.staff_ends_label()}
					value={asDateValue(project.endsAt)}
				/>
			{/snippet}
		</Action>
	{/snippet}

	{#snippet menu()}
		{#if isProjectArchived(project.status)}
			<Action
				action={setProjectStatusForm}
				label={m.staff_projects_id_unarchive_label()}
				modalTitle={m.staff_projects_id_unarchive_project_title()}
				successToast={m.staff_projects_id_project_unarchived_toast()}
			>
				{#snippet form()}
					<input {...statusFields.id.as('hidden', project.id)} />
					<input {...statusFields.status.as('hidden', PROJECT_UNARCHIVED_STATUS)} />
					<p class="text-sm">{m.staff_projects_id_returns_active_list_with_its_text()}</p>
				{/snippet}
			</Action>
		{:else}
			<Action
				action={archiveForm}
				label={m.staff_archive_label()}
				modalTitle={m.staff_projects_id_archive_project_title()}
				successToast={m.staff_projects_id_project_archived_toast()}
			>
				{#snippet form()}
					<input {...archiveForm.fields.id.as('hidden', project.id)} />
					<Field
						field={archiveForm.fields.status}
						type="select"
						label={m.staff_outcome_label()}
						options={projectArchiveOutcomeOptions}
						value="done"
						description={project.suggestionId
							? m.staff_projects_id_suggestion_answers_reports_same_outcome_body()
							: undefined}
					/>
				{/snippet}
			</Action>
		{/if}
		{#if data.canCreateBallot}
			<CreateBallotAction
				kind="member"
				panel="staff"
				decides={{ projectId: project.id, title: project.name }}
			/>
		{/if}
	{/snippet}
</PageHeader>

<PageContent>
	<div
		class="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm"
		aria-label={m.staff_projects_id_project_status_label()}
	>
		{#if isProjectArchived(project.status)}
			<Badge variant="ghost">{m.staff_archived_label()}</Badge>
		{/if}
		<span class="inline-flex items-center gap-2">
			<progress
				class="progress w-28 progress-success"
				value={progress.done}
				max={Math.max(progress.total, 1)}
				aria-label={m.staff_projects_id_tasks_done_label()}
			></progress>
			<span class="inline-flex items-center gap-1">
				<ParaglideMessage
					message={m.staff_projects_id_text}
					inputs={{ done: progress.done, total: progress.total }}
				>
					{#snippet strong({ children })}<strong>{@render children?.()}</strong>{/snippet}
				</ParaglideMessage>
				<IconCheck size={14} aria-label={m.staff_projects_id_tasks_done_2_label()} />
			</span>
		</span>
		<span class="text-muted">
			{#if project.startsAt}
				{formatDateShort(project.startsAt)}{project.endsAt
					? ` – ${formatDateShort(project.endsAt)}`
					: m.staff_projects_id_onward_text()}
			{:else}
				{m.staff_projects_id_no_dates_set_text()}
			{/if}
		</span>
	</div>

	<details class="collapse-arrow collapse border border-base-300">
		<summary class="collapse-title font-medium">{m.staff_about_label()}</summary>
		<div class="collapse-content space-y-4 text-sm">
			{#if project.description}
				<p class="whitespace-pre-wrap">{project.description}</p>
			{:else}
				<p class="text-muted">{m.staff_projects_id_no_description_yet_add_one_text()}</p>
			{/if}
			<DefinitionList>
				{#if origin.suggestion}
					<Fact label={m.staff_suggested_label()}>
						<a class="link" href={resolve(`staff/suggestions/${origin.suggestion.id}`)}>
							{origin.suggestion.title}
						</a>
					</Fact>
				{/if}
				{#if origin.ballot}
					<Fact label={m.staff_projects_id_authorised_by_label()}>
						<BallotLine
							ballot={origin.ballot}
							href={surfaces.ballots ? resolve(`staff/ballots/${origin.ballot.id}`) : null}
						/>
					</Fact>
				{/if}
				{#each origin.decidedBy as b (b.id)}
					<Fact label={m.staff_projects_id_put_ballot_label()}>
						<BallotLine
							ballot={b}
							href={surfaces.ballots ? resolve(`staff/ballots/${b.id}`) : null}
						/>
					</Fact>
				{/each}
				{#if !origin.suggestion && !origin.ballot && origin.decidedBy.length === 0}
					<Fact label={m.staff_projects_id_origin_label()}>
						{m.staff_projects_id_staff_started_directly_text()}
					</Fact>
				{/if}
				{#if family.parent}
					<Fact label={m.staff_projects_id_parent_project_label()}>
						<a class="link" href={resolve(`staff/tasks/projects/${family.parent.id}`)}>
							{family.parent.name}
						</a>
					</Fact>
				{/if}
				{#if family.children.length > 0}
					<Fact label={m.staff_projects_id_child_projects_label()}>
						<span class="flex flex-wrap gap-x-3 gap-y-1">
							{#each family.children as child (child.id)}
								<a class="link" href={resolve(`staff/tasks/projects/${child.id}`)}>{child.name}</a>
							{/each}
						</span>
					</Fact>
				{/if}
				{#if data.attachments.events.length > 0}
					<Fact label={m.staff_projects_id_events_label()}>
						<span class="flex flex-wrap gap-2">
							{#each data.attachments.events as ev (ev.id)}
								<EntityChip ref={ev.ref} />
							{/each}
						</span>
					</Fact>
				{/if}
			</DefinitionList>
		</div>
	</details>

	<div class="flex flex-col items-stretch lg:flex-row lg:items-start">
		<div class="@container min-w-0 flex-1 space-y-4">
			<TaskCatalogue projectId={project.id} />
			<RelatedShifts subject={{ type: 'project', id: project.id }} />
			<!-- Loaded only when opened: most visits are for the table above. -->
			<details class="collapse-arrow collapse border border-base-300" bind:open={graphOpen}>
				<summary class="collapse-title font-medium">
					{m.staff_projects_id_task_graph_2_label()}
				</summary>
				<div class="collapse-content">
					{#if graphOpen}<TaskGraph projectId={project.id} />{/if}
				</div>
			</details>
		</div>
		<aside class="activity-panel">
			<ActivityCard
				query={(limit) =>
					getProjectActivity(limit ? { projectId: project.id, limit } : { projectId: project.id })}
				projectId={project.id}
			/>
		</aside>
	</div>
</PageContent>

<style>
	/* Below the list on a phone; a sticky sidebar from lg. */
	.activity-panel {
		margin-top: 1rem;
	}
	@media (width >= 64rem) {
		.activity-panel {
			position: sticky;
			top: 1rem;
			flex-shrink: 0;
			width: 20rem;
			max-height: calc(100dvh - 5rem);
			overflow-y: auto;
			margin-top: 0;
			margin-left: 1rem;
		}
	}
	@media (width >= 80rem) {
		.activity-panel {
			width: 24rem;
		}
	}
</style>
