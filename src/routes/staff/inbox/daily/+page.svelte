<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { formatDateShortYear } from '#lib/utils/format.js';
	/**
	 * Daily — one thread, one decision, no list scanning.
	 *
	 * Outside the two-pane layout on purpose: the queue is a list you scan and
	 * this is the opposite of that. The three states (start card, session,
	 * summary) are one route because they are one activity, and a session that
	 * navigated between them would put its own progress in the back button.
	 *
	 * Every part below the session bar is the queue's, unchanged —
	 * `ThreadTimeline`, `DetailsPanel`, `DispositionBar` in its focus variant.
	 * That is the constraint the component inventory sets: a primitive must
	 * behave identically here and in the queue.
	 */
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { IconArrowDown, IconX } from '@tabler/icons-svelte';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { errorMessage } from '#lib/error-message.js';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import Card from '#lib/components/ui/Card/Card.svelte';
	import CardBody from '#lib/components/ui/Card/CardBody.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import ThreadTimeline from '#lib/components/inbox/ThreadTimeline.svelte';
	import DispositionBar from '#lib/components/inbox/DispositionBar.svelte';
	import { getInboxDailyScope, getInboxThread } from '#lib/remote/inbox.remote.js';
	import { useShortcut } from '#lib/useShortcut.svelte.js';
	import { waitingDays } from '#lib/components/inbox/thread-status.js';
	import { channelLabel } from '#lib/components/inbox/channels.js';
	import { session, doneToday, markDoneToday } from './session.svelte';
	import DailyStartCard from './DailyStartCard.svelte';
	import SessionSummary from './SessionSummary.svelte';

	// The page's one load-bearing query. Each thread is fetched as the session
	// reaches it — seven small reads spread through the session rather than one
	// large one before it starts.
	const scope = $derived(await getInboxDailyScope());

	// Esc leaves. A session is not a place you should have to find your way out
	// of, and the browser back button would land you mid-session on a reload.
	useShortcut(
		() => 'escape',
		() => {
			if (session.started) leave();
		}
	);

	function leave() {
		session.end();
		void goto(resolve('staff/inbox'));
	}

	function finish() {
		markDoneToday();
	}
</script>

<PageContent width="3xl" class="py-6">
	{#if !session.started}
		{#if scope.threadIds.length === 0}
			<EmptyState
				title={m.staff_inbox_daily_title()}
				description={m.staff_inbox_daily_description_body()}
			/>
			<div class="flex justify-center">
				<Button href={resolve('staff/inbox')} variant="default">
					{m.staff_back_inbox_label()}
				</Button>
			</div>
		{:else}
			<DailyStartCard
				{scope}
				alreadyDone={doneToday()}
				onstart={() => session.start(scope)}
				oncancel={leave}
			/>
		{/if}
	{:else if session.finished}
		<SessionSummary
			onclose={() => {
				finish();
				leave();
			}}
		/>
	{:else}
		<div class="flex items-center justify-between gap-3">
			<div class="flex items-baseline gap-3">
				<h1 class="text-xl font-bold">{m.staff_inbox_daily_daily_title()}</h1>
				<span class="text-muted text-sm">
					{m.staff_inbox_daily_text({ position: session.position, total: session.total })}
				</span>
			</div>
			<Button variant="ghost" size="sm" onclick={leave}>
				<IconX size={16} />
				{m.staff_inbox_daily_esc_exit_label()}
			</Button>
		</div>

		{#key session.currentId}
			{#await getInboxThread(session.currentId!)}
				<div class="flex flex-1 items-center justify-center">
					<span class="loading loading-spinner"></span>
				</div>
			{:then t}
				<Card>
					<CardBody class="gap-4">
						<div class="flex flex-wrap items-baseline justify-between gap-2">
							<h2 class="text-lg font-bold">
								{t.contactUserName ??
									t.contactName ??
									t.contactEmail ??
									m.staff_inbox_daily_conversation_title()}
							</h2>
							<!-- The age line is the pressure signal, and in Daily it is the
							     only context on screen — there is no list beside it saying
							     how this thread compares to the rest. -->
							<p class="text-muted text-sm">
								{m.staff_inbox_daily_waiting_days_text({
									value: t.subject ?? channelLabel(t.channel),
									waitingDays: waitingDays(t),
									count: waitingDays(t)
								})}
							</p>
						</div>

						<div class="max-h-96 overflow-y-auto">
							<ThreadTimeline
								messages={t.messages}
								channel={t.channel}
								notes={t.notes}
								contactName={t.contactName}
							/>
						</div>

						{#if t.awaitingReplySince}
							<p class="text-subtle text-sm">
								{m.staff_inbox_daily_no_response_since_text({
									formatDateShortYear: formatDateShortYear(new Date(t.awaitingReplySince))
								})}
							</p>
						{/if}

						<!-- Reply and Assign hand control back to the surface, same as in
						     the queue. Here that surface is the thread page, because a
						     composer inside a one-at-a-time session is a second thing to
						     decide about before you can make the first decision. -->
						<DispositionBar
							threadId={t.id}
							status={t.status}
							awaiting={!!t.awaitingReplySince}
							variant="focus"
							onreply={() => goto(resolve(`staff/inbox/${t.id}`))}
							onassign={() => goto(resolve(`staff/inbox/${t.id}`))}
							ondisposed={(action) => session.dispose(action)}
						/>
					</CardBody>
				</Card>
			{:catch error}
				<Alert type="error">{m.ui_load_failed_body({ error: errorMessage(error) })}</Alert>
			{/await}

			<div class="flex justify-center">
				<Button variant="ghost" size="sm" onclick={() => session.skip()}>
					<IconArrowDown size={16} />
					{m.staff_inbox_daily_skip_stays_open_moves_end_label()}
				</Button>
			</div>
		{/key}
	{/if}
</PageContent>
