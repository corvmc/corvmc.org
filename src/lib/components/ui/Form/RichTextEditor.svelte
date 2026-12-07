<script lang="ts">
	import '#lib/prose.css';
	import { m } from '#lib/paraglide/messages.js';
	import Button from '#lib/components/ui/Button.svelte';
	import { untrack } from 'svelte';
	import { browser } from '$app/env';
	import type { Editor } from '@tiptap/core';
	import {
		IconBold,
		IconItalic,
		IconUnderline,
		IconList,
		IconListNumbers,
		IconBlockquote,
		IconLink,
		IconH3
	} from '@tabler/icons-svelte';

	let {
		value = $bindable(''),
		placeholder = ''
	}: {
		value?: string;
		placeholder?: string;
	} = $props();

	let element = $state<HTMLDivElement>();
	let editor = $state<Editor>();
	// Bump on every editor transaction so toolbar active-states stay reactive.
	let tick = $state(0);

	// The last external value this editor applied (or produced via onUpdate).
	// Tiptap normalizes content on parse — plain text 'foo' becomes '<p>foo</p>'
	// — so a stored plain-text value can NEVER equal getHTML(). Without this
	// guard the reconcile effect below re-fires setContent (whose transactions
	// write `tick`) on every flush, and Svelte's flush guard throws
	// effect_update_depth_exceeded — the crash that took down the profile and
	// band edit pages for any profile with a plain-text bio. Deliberately a
	// plain (non-reactive) variable.
	let lastApplied: string | null = null;

	// tiptap is imported here, not at the top: a static import puts it in the
	// JavaScript every route that can show this editor preloads (#3158).
	$effect(() => {
		if (!browser || !element) return;
		const el = element;
		let ed: Editor | undefined;
		let cancelled = false;
		void Promise.all([import('@tiptap/core'), import('@tiptap/starter-kit')]).then(
			([{ Editor }, { default: StarterKit }]) => {
				if (cancelled) return;
				lastApplied = untrack(() => value) ?? '';
				ed = new Editor({
					element: el,
					extensions: [StarterKit.configure({ heading: { levels: [3] } })],
					content: untrack(() => value) || '',
					editorProps: {
						attributes: {
							class: 'prose prose-sm max-w-none min-h-32 px-3 py-2 focus:outline-none'
						}
					},
					onUpdate: ({ editor }) => {
						value = editor.getHTML();
						lastApplied = value;
						// Notify the surrounding FormField/Form so dirty tracking fires.
						el.dispatchEvent(new Event('input', { bubbles: true }));
					},
					onTransaction: () => {
						tick++;
					}
				});
				editor = ed;
			}
		);
		return () => {
			cancelled = true;
			ed?.destroy();
			editor = undefined;
		};
	});

	// Tiptap renders an empty document as '<p></p>', so a falsy external value
	// and an empty editor are the same content — without this equivalence the
	// reconcile effect below fires a spurious setContent on every mount with an
	// empty value.
	function sameContent(a: string, b: string): boolean {
		const norm = (s: string) => (s === '' || s === '<p></p>' ? '' : s);
		return norm(a) === norm(b);
	}

	// Reflect external value changes (e.g. async profile load, form reset).
	// Each distinct external value is applied at most once (see lastApplied).
	$effect(() => {
		const v = value ?? '';
		if (!editor || v === lastApplied) return;
		lastApplied = v;
		if (
			!sameContent(
				v,
				untrack(() => editor!.getHTML())
			)
		) {
			editor.commands.setContent(v || '', { emitUpdate: false });
		}
	});

	function isActive(name: string, attrs?: Record<string, unknown>): boolean {
		void tick;
		return editor?.isActive(name, attrs) ?? false;
	}

	function toggleLink() {
		if (!editor) return;
		if (editor.isActive('link')) {
			editor.chain().focus().unsetLink().run();
			return;
		}
		const url = window.prompt('Link URL');
		if (url) editor.chain().focus().setLink({ href: url }).run();
	}
</script>

<div class="rounded-box border border-base-300">
	{#if editor}
		<div class="join flex flex-wrap rounded-b-none border-b border-base-300">
			<Button
				type="button"
				variant="ghost"
				size="xs"
				shape="square"
				class="join-item rounded-b-none {isActive('bold') ? 'btn-active' : ''}"
				aria-label={m.ui_editor_bold_label()}
				onclick={() => editor!.chain().focus().toggleBold().run()}
			>
				<IconBold size={16} />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				shape="square"
				class="join-item {isActive('italic') ? 'btn-active' : ''}"
				aria-label={m.ui_editor_italic_label()}
				onclick={() => editor!.chain().focus().toggleItalic().run()}
			>
				<IconItalic size={16} />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				shape="square"
				class="join-item {isActive('underline') ? 'btn-active' : ''}"
				aria-label={m.ui_editor_underline_label()}
				onclick={() => editor!.chain().focus().toggleUnderline().run()}
			>
				<IconUnderline size={16} />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				shape="square"
				class="join-item {isActive('heading', { level: 3 }) ? 'btn-active' : ''}"
				aria-label={m.ui_editor_heading_label()}
				onclick={() => editor!.chain().focus().toggleHeading({ level: 3 }).run()}
			>
				<IconH3 size={16} />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				shape="square"
				class="join-item {isActive('bulletList') ? 'btn-active' : ''}"
				aria-label={m.ui_editor_bullet_list_label()}
				onclick={() => editor!.chain().focus().toggleBulletList().run()}
			>
				<IconList size={16} />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				shape="square"
				class="join-item {isActive('orderedList') ? 'btn-active' : ''}"
				aria-label={m.ui_editor_numbered_list_label()}
				onclick={() => editor!.chain().focus().toggleOrderedList().run()}
			>
				<IconListNumbers size={16} />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				shape="square"
				class="join-item {isActive('blockquote') ? 'btn-active' : ''}"
				aria-label={m.ui_editor_quote_label()}
				onclick={() => editor!.chain().focus().toggleBlockquote().run()}
			>
				<IconBlockquote size={16} />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="xs"
				shape="square"
				class="join-item rounded-b-none {isActive('link') ? 'btn-active' : ''}"
				aria-label={m.ui_editor_link_label()}
				onclick={toggleLink}
			>
				<IconLink size={16} />
			</Button>
			<div
				class="filler btn pointer-events-none join-item grow rounded-b-none btn-ghost btn-xs"
			></div>
		</div>
	{/if}
	<div bind:this={element} data-placeholder={placeholder}></div>
</div>
