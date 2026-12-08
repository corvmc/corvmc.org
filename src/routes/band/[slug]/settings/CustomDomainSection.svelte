<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ParaglideMessage } from '@inlang/paraglide-js-svelte';
	import { refreshAll } from '$app/navigation';
	import { toast } from 'svelte-sonner';
	import Form from '#lib/components/ui/Form/Form.svelte';
	import FormField from '#lib/components/ui/Form/FormField.svelte';
	import SubmitButton from '#lib/components/ui/Form/SubmitButton.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import {
		setCustomDomain,
		refreshCustomDomain,
		removeCustomDomain
	} from '#lib/remote/band-custom-domain.remote.js';
	import type { getCustomDomain } from '#lib/remote/band-custom-domain.remote.js';
	import type { CustomDomainStatus } from '#lib/server/db/schema/band-site.js';
	import { bandSiteUrl } from '#lib/utils/band-site-url.js';
	import * as env from '$app/env/public';

	// Resolved prop, not an awaited query — a top-level await here would mark the
	// fields.X.as() expressions below as async deriveds (see BandProfileForm).
	let { slug, domain }: { slug: string; domain: Awaited<ReturnType<typeof getCustomDomain>> } =
		$props();

	const setFields = setCustomDomain.fields;
	const refreshFields = refreshCustomDomain.fields;
	const removeFields = removeCustomDomain.fields;

	// The free address, shown as the fallback wherever a custom domain isn't in
	// play. Derived from PUBLIC_SITE_URL so dev and staging don't claim corvmc.org.
	const freeAddress = $derived(bandSiteUrl(slug, env.PUBLIC_SITE_URL).replace(/^https?:\/\//, ''));

	const statusVariant: Record<CustomDomainStatus, 'success' | 'warning' | 'error'> = {
		active: 'success',
		pending: 'warning',
		failed: 'error'
	};
	const statusLabel: Record<CustomDomainStatus, string> = {
		active: 'Live',
		pending: 'Waiting on DNS',
		failed: 'Failed'
	};
</script>

<section class="space-y-4">
	<div class="flex items-center gap-3">
		<h2 class="text-lg font-semibold">
			{m.band_slug_settings_custom_domain_section_custom_domain_title()}
		</h2>
		<!-- Only meaningful once a domain is actually connected — a stored status
		     with the feature switched off would read as a live domain. -->
		{#if domain.configured && domain.domain && domain.status}
			<Badge variant={statusVariant[domain.status]}>{statusLabel[domain.status]}</Badge>
		{/if}
	</div>

	{#if !domain.configured}
		<div class="alert">
			<p class="text-sm">
				<ParaglideMessage
					message={m.band_slug_settings_custom_domain_section_custom_domains_aren_text}
					inputs={{ freeAddress }}
				>
					{#snippet strong({ children })}<strong>{@render children?.()}</strong>{/snippet}
				</ParaglideMessage>
			</p>
		</div>
	{:else if domain.domain}
		<InfoCard title={domain.domain}>
			{#if domain.status === 'active'}
				<p class="text-sm">
					<ParaglideMessage
						message={m.band_slug_settings_custom_domain_section_site_live_at_point_text}
						inputs={{ domain: domain.domain, cnameTarget: domain.cnameTarget }}
					>
						{#snippet strong({ children })}<strong>
								{@render children?.()}
							</strong>{/snippet}{#snippet code({ children })}<code class="text-xs">
								{@render children?.()}
							</code>{/snippet}
					</ParaglideMessage>
				</p>
			{:else if domain.status === 'failed'}
				<p class="text-sm">
					{m.band_slug_settings_custom_domain_section_we_couldn_t_verify_text()}
				</p>
			{:else}
				<p class="text-sm">
					{m.band_slug_settings_custom_domain_section_add_these_records_a_text()}
				</p>
			{/if}

			{#if domain.verification && domain.status !== 'active'}
				<div class="mt-3 overflow-x-auto">
					<table class="table table-sm">
						<thead>
							<tr>
								<th>{m.band_type_label()}</th><th>{m.band_name_label()}</th><th>
									{m.band_slug_settings_custom_domain_section_value_label()}
								</th>
							</tr>
						</thead>
						<tbody>
							{#if domain.verification.ownership}
								<tr>
									<td>{m.band_slug_settings_custom_domain_section_txt_text()}</td>
									<td class="font-mono text-xs break-all">{domain.verification.ownership.name}</td>
									<td class="font-mono text-xs break-all">{domain.verification.ownership.value}</td>
								</tr>
							{/if}
							{#if domain.verification.ssl}
								<tr>
									<td>{m.band_slug_settings_custom_domain_section_txt_text()}</td>
									<td class="font-mono text-xs break-all">{domain.verification.ssl.name}</td>
									<td class="font-mono text-xs break-all">{domain.verification.ssl.value}</td>
								</tr>
							{/if}
							<tr>
								<td>{m.band_slug_settings_custom_domain_section_cname_text()}</td>
								<td class="font-mono text-xs break-all">{domain.domain}</td>
								<td class="font-mono text-xs break-all">{domain.verification.cnameTarget}</td>
							</tr>
						</tbody>
					</table>
				</div>
			{/if}

			<div class="mt-4 flex flex-wrap justify-end gap-2">
				{#if domain.status !== 'active'}
					<Form
						remote={refreshCustomDomain}
						onsuccess={() => {
							toast.success(m.band_slug_settings_custom_domain_section_status_updated_toast());
							refreshAll();
						}}
					>
						<input {...refreshFields.slug.as('hidden', slug)} />
						<SubmitButton
							label={m.band_slug_settings_custom_domain_section_check_status_label()}
							successLabel={m.band_slug_settings_custom_domain_section_checked_label()}
							variant="default"
							size="sm"
							outline
						/>
					</Form>
				{/if}
				<Form
					remote={removeCustomDomain}
					onsuccess={() => {
						toast.success(m.band_slug_settings_custom_domain_section_custom_domain_remov_toast());
						refreshAll();
					}}
				>
					<input {...removeFields.slug.as('hidden', slug)} />
					<SubmitButton
						label={m.band_remove_label()}
						successLabel={m.band_removed_label()}
						variant="ghost"
						size="sm"
						class="text-error"
					/>
				</Form>
			</div>
		</InfoCard>
	{:else}
		<InfoCard title={m.band_slug_settings_custom_domain_section_title()}>
			<p class="text-sm">
				<ParaglideMessage
					message={m.band_slug_settings_custom_domain_section_serve_band_s_site_f_text}
					inputs={{ freeAddress }}
				>
					{#snippet strong({ children })}<strong>{@render children?.()}</strong>{/snippet}
				</ParaglideMessage>
			</p>
			<Form
				remote={setCustomDomain}
				onsuccess={() => {
					toast.success(m.band_slug_settings_custom_domain_section_domain_added_add_dn_toast());
					refreshAll();
				}}
			>
				<input {...setFields.slug.as('hidden', slug)} />
				<div class="mt-3 space-y-3">
					<FormField
						field={setFields.domain}
						type="text"
						label={m.band_slug_settings_custom_domain_section_domain_label()}
						placeholder={m.band_slug_settings_custom_domain_section_placeholder()}
						description={m.band_slug_settings_custom_domain_section_description_body()}
						required
					/>
					<div class="flex justify-end">
						<SubmitButton
							label={m.band_slug_settings_custom_domain_section_add_domain_label()}
							successLabel={m.band_slug_settings_custom_domain_section_added_label()}
							variant="primary"
							size="sm"
						/>
					</div>
				</div>
			</Form>
		</InfoCard>
	{/if}
</section>
