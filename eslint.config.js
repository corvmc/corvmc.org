import noRawFormElements from './eslint-rules/no-raw-form-elements.js';
import noUtilitySoup from './eslint-rules/no-utility-soup.js';
import noClampedTieredTable from './eslint-rules/no-clamped-tiered-table.js';
import noInlineAlertAction from './eslint-rules/no-inline-alert-action.js';
import pageHeaderWidthMatchesContent from './eslint-rules/page-header-width-matches-content.js';
import noDeadDaisyuiClasses from './eslint-rules/no-dead-daisyui-classes.js';
import noDuplicateFieldNames from './eslint-rules/no-duplicate-field-names.js';
import noDbTransaction from './eslint-rules/no-db-transaction.js';
import noDriverMessageMatch from './eslint-rules/no-driver-message-match.js';
import noUnqualifiedCorrelation from './eslint-rules/no-unqualified-correlation.js';
import stableCreatedAtOrder from './eslint-rules/stable-created-at-order.js';
import noCheckThenInsert from './eslint-rules/no-check-then-insert.js';
import noConcurrentRemoteQueries from './eslint-rules/no-concurrent-remote-queries.js';
import refreshTheComposedQuery from './eslint-rules/refresh-the-composed-query.js';
import noDomainImportsInUi from './eslint-rules/no-domain-imports-in-ui.js';
import noContactSchemaImports from './eslint-rules/no-contact-schema-imports.js';
import noDirectFinancialEntryWrites from './eslint-rules/no-direct-financial-entry-writes.js';
import auditDeclared from './eslint-rules/audit-declared.js';
import noUnwrappedRemoteMutation from './eslint-rules/no-unwrapped-remote-mutation.js';
import noClippedRowAction from './eslint-rules/no-clipped-row-action.js';
import definiteActionLabels from './eslint-rules/definite-action-labels.js';
import noRawFileInput from './eslint-rules/no-raw-file-input.js';
import noTrackedCommandInEffect from './eslint-rules/no-tracked-command-in-effect.js';
import preferTermMessages from './eslint-rules/prefer-term-messages.js';
import clubTimeDates from './eslint-rules/club-time-dates.js';
import eachKeyUnique from './eslint-rules/each-key-unique.js';
import noWordingLocators from './eslint-rules/no-wording-locators.js';
import noSvelteElement from './eslint-rules/no-svelte-element.js';
import noAssertedRouteParam from './eslint-rules/no-asserted-route-param.js';
import noLiteralUiText from './eslint-rules/no-literal-ui-text.js';
import noManualFieldName from './eslint-rules/no-manual-field-name.js';
import noInteractiveAwait from './eslint-rules/no-interactive-await.js';
import requireAwaitCatch from './eslint-rules/require-await-catch.js';
import messageKeyRole from './eslint-rules/message-key-role.js';
import bookingTermsByBooker from './eslint-rules/booking-terms-by-booker.js';

import prettier from 'eslint-config-prettier';
import path from 'node:path';
import { includeIgnoreFile } from '@eslint/compat';
import js from '@eslint/js';
import svelte from 'eslint-plugin-svelte';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import ts from 'typescript-eslint';
import svelteConfig from './kit.config.js';

const gitignorePath = path.resolve(import.meta.dirname, '.gitignore');

// The `custom` plugin must be registered in exactly one config object — eslint's
// flat config rejects the same plugin namespace appearing in more than one config
// ("Cannot redefine plugin custom"), even with an identical object. So register it
// globally here and let the file-scoped blocks below only *enable* its rules.
const customPlugin = {
	rules: {
		'no-raw-form-elements': noRawFormElements,
		'no-utility-soup': noUtilitySoup,
		'no-clamped-tiered-table': noClampedTieredTable,
		'no-inline-alert-action': noInlineAlertAction,
		'page-header-width-matches-content': pageHeaderWidthMatchesContent,
		'no-dead-daisyui-classes': noDeadDaisyuiClasses,
		'no-duplicate-field-names': noDuplicateFieldNames,
		'stable-created-at-order': stableCreatedAtOrder,
		'no-check-then-insert': noCheckThenInsert,
		'no-db-transaction': noDbTransaction,
		'no-driver-message-match': noDriverMessageMatch,
		'booking-terms-by-booker': bookingTermsByBooker,
		'no-unqualified-correlation': noUnqualifiedCorrelation,
		'no-concurrent-remote-queries': noConcurrentRemoteQueries,
		'refresh-the-composed-query': refreshTheComposedQuery,
		'no-domain-imports-in-ui': noDomainImportsInUi,
		'no-contact-schema-imports': noContactSchemaImports,
		'no-direct-financial-entry-writes': noDirectFinancialEntryWrites,
		'no-unwrapped-remote-mutation': noUnwrappedRemoteMutation,
		'audit-declared': auditDeclared,
		'no-clipped-row-action': noClippedRowAction,
		'definite-action-labels': definiteActionLabels,
		'no-raw-file-input': noRawFileInput,
		'no-tracked-command-in-effect': noTrackedCommandInEffect,
		'club-time-dates': clubTimeDates,
		'each-key-unique': eachKeyUnique,
		// Registered, not enabled: the tree has ~256 hits and every lint run is
		// `--max-warnings 0`. `pnpm lint:terms` reports them; enable it below once
		// they are cleared (#2099). See docs/development/conventions.md#terminology.
		'prefer-term-messages': preferTermMessages,
		// Enabled below for specs and e2e (#2189).
		'no-wording-locators': noWordingLocators,
		'no-svelte-element': noSvelteElement,
		'no-asserted-route-param': noAssertedRouteParam,
		// Enabled below for shipped `.svelte` (#2099).
		'no-literal-ui-text': noLiteralUiText,
		'no-manual-field-name': noManualFieldName,
		'no-interactive-await': noInteractiveAwait,
		'require-await-catch': requireAwaitCatch,
		'message-key-role': messageKeyRole
	}
};

/**
 * `$lib` is gone in kit 3, and `#lib` resolves only with the file's extension.
 * The rest is what kit 3 deprecates in favour of something this tree already uses.
 */
const IMPORT_PATTERNS = [
	{
		regex: '^\\$lib(/|$)',
		message: 'Import through #lib with the extension: #lib/foo.js, #lib/Foo.svelte.'
	},
	{
		regex: '^#lib/(?!.*\\.(js|svelte|json|css|svg|png|jpg|webp|txt)(\\?.*)?$)',
		message: 'A #lib import needs its extension: .js for a .ts file, /index.js for a folder.'
	},
	{
		regex: '^\\$env/',
		message: 'Deprecated in kit 3. Read variables from $app/env/private or $app/env/public.'
	},
	{
		regex: '^\\$app/environment$',
		message: 'Deprecated in kit 3. Import from $app/env.'
	},
	{
		regex: '^\\$app/navigation$',
		importNames: ['invalidateAll'],
		message: 'Deprecated in kit 3. Use refreshAll.'
	},
	{
		regex: '^\\$app/navigation$',
		importNames: ['pushState', 'replaceState'],
		message: 'Deprecated in kit 3. Use goto(url, { shallow: true }), with replace: true to replace.'
	},
	{
		regex: '^@sveltejs/kit$',
		importNames: ['json', 'text'],
		message: 'Deprecated in kit 3. Use Response.json(...) or new Response(...).'
	}
];

const STORAGE_GLOBALS = ['localStorage', 'sessionStorage'].map((name) => ({
	name,
	message: 'Use readStored() and writeStored() from #lib/browser-storage.js.'
}));

const GUARD_HELPERS = {
	name: '#lib/server/authorization.js',
	importNames: ['requireStaff', 'isStaff', 'hasRole', 'hasAnyRole'],
	message:
		'Guard on a capability: requireCapability(cap), or can(cap) for a branch. See docs/architecture/overview.md#roles.'
};

export default defineConfig(
	includeIgnoreFile(gitignorePath),
	// Generated by `wrangler types` — not authored source, ships with its own /* eslint-disable */.
	{ ignores: ['worker-configuration.d.ts'] },
	js.configs.recommended,
	ts.configs.recommended,
	svelte.configs.recommended,
	prettier,
	svelte.configs.prettier,
	{
		languageOptions: { globals: { ...globals.browser, ...globals.node } },
		rules: {
			// typescript-eslint strongly recommend that you do not use the no-undef lint rule on TypeScript projects.
			// see: https://typescript-eslint.io/troubleshooting/faqs/eslint/#i-get-errors-from-the-no-undef-rule-about-global-variables-not-being-defined-even-though-there-are-no-typescript-errors
			'no-undef': 'off',
			// Downgraded from the typescript-eslint recommended default (error) so the remaining
			// `any` usages stay visible without blocking CI, to be paid down incrementally. See
			// the override below for why test files are exempt rather than counted.
			'@typescript-eslint/no-explicit-any': 'warn',
			// Honour the conventional `_`-prefix for intentionally-unused bindings (e.g.
			// `{#each items as _, i}`, unused catch params). The rule still errors on all
			// other unused identifiers.
			'@typescript-eslint/no-unused-vars': [
				'error',
				{ argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }
			],
			// Error, not warn — the rule IS satisfiable, which the note it used to carry
			// got wrong. It is type-aware: `expressionIsAllowedType` accepts any
			// expression whose type is structurally `ResolvedPathname` from
			// `$app/types`. So a shared component that takes a route as a prop types
			// it `ResolvedPathname` rather than `string`, and the obligation moves to
			// the caller, which is the one place that actually holds the route
			// literal. (`Pathname` does not work — the rule tests assignability in
			// both directions and `Pathname` is a strict subtype.)
			//
			// `ignoreGoto` is the genuine exemption. Links get
			// `allowAbsolute`, `allowFragment` and `allowNullish`, but `goto()`
			// gets no allowances at all, and this app's list pages
			// navigate by rebuilding `page.url` with new search params — a resolved
			// route with a query string appended, which has no route id to resolve as
			// a whole. See docs/development/template-audit.md.
			'svelte/no-navigation-without-resolve': ['error', { ignoreGoto: true }],
			// A typeless <button> submits the nearest form, which may be a parent
			// component's (#2651). `Button.svelte` defaults to `button`; raw ones say.
			'svelte/button-has-type': 'error',
			// A template literal over `resolve()` makes TypeScript expand the whole
			// typed-route union, which sits at its complexity limit (#1610).
			'no-restricted-syntax': [
				'error',
				{
					selector: "TemplateLiteral > CallExpression[callee.name='resolve']",
					message:
						'Append a query with withQuery() from $lib/utils/with-query, not a template literal over resolve().'
				},
				{
					selector:
						"CallExpression[callee.name='goto'] > ObjectExpression > Property[key.name=/^(replaceState|invalidateAll)$/]",
					message: 'Deprecated in kit 3. goto takes replace and refreshAll.'
				},
				{
					// Kit names a remote form's fields `<key>/<form id>`, so reading a
					// form element's FormData by bare key gets null (#2571).
					selector: "NewExpression[callee.name='FormData'][arguments.length>0]",
					message:
						'Read a remote form field with formValue() from ui/Form/form-value, not FormData.get() by bare key.'
				},
				{
					// Only Form holds a submit made before kit's listener attaches (#3220).
					selector: "CallExpression[callee.property.name='enhance']",
					message: 'Wrap a remote form in <Form remote={…}> from ui/Form, not .enhance().'
				}
			]
		}
	},
	{
		// With site storage blocked, naming either global throws, `typeof` included (#3545).
		files: ['src/**/*.{ts,js,svelte}'],
		ignores: ['src/**/*.spec.ts', 'src/lib/browser-storage.ts'],
		rules: {
			'no-restricted-globals': ['error', ...STORAGE_GLOBALS],
			'no-restricted-properties': [
				'error',
				...['window', 'globalThis', 'self'].flatMap((object) =>
					STORAGE_GLOBALS.map(({ name, message }) => ({ object, property: name, message }))
				)
			]
		}
	},
	{
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				projectService: true,
				extraFileExtensions: ['.svelte'],
				parser: ts.parser,
				svelteConfig
			}
		}
	},
	{
		// Register the custom plugin once, globally; the blocks below only enable rules.
		plugins: { custom: customPlugin }
	},
	{
		// `no-explicit-any` exists to pay down `any` in *shipped* code. It has no purchase on a
		// test double: the dominant shape here is
		// `vi.mocked(db.select).mockReturnValue({ from } as any)` — a one-method stub cast to
		// drizzle's full query-builder chain type, which is not expressible in less code than the
		// test itself. Measured at 5b45863: 428 warnings, of which 377 were tests/scripts/e2e and
		// only 51 were production source. The 377 buried the 51 well enough that the count grew
		// from ~200 to 428 unnoticed, so the number had stopped meaning anything.
		//
		// This is bookkeeping, not a safety gain — it silences warnings rather than typing
		// anything. It is narrow, though: `vi.mocked(db.select)` stays typed, and only the mock's
		// *return shape* is cast, so a signature change in the code under test still fails.
		files: ['**/*.spec.ts', '**/*.test.ts', 'scripts/**', 'e2e/**'],
		rules: { '@typescript-eslint/no-explicit-any': 'off' }
	},
	{
		// Tests locate by structure and assert state, not UI copy (#2189).
		files: ['**/*.spec.ts', 'e2e/**/*.ts'],
		rules: { 'custom/no-wording-locators': 'error' }
	},
	{
		// The Form boundary applies to every theme, so this one keeps its full reach.
		files: ['**/+page.svelte'],
		rules: { 'custom/no-raw-form-elements': 'warn' }
	},
	{
		// `band-site/` is a separate theme context with its own token set
		// (`src/lib/themes/band-site/index.css`) and deliberately neutral print-style
		// greys, so the app's components and semantic utilities are the wrong target
		// for it. template-audit.md has declared it out of scope since Phase 1; this
		// is that decision written where the rule can read it.
		files: ['**/+page.svelte'],
		ignores: ['src/routes/band-site/**'],
		rules: { 'custom/no-utility-soup': 'warn' }
	},
	{
		files: ['**/*.svelte'],
		rules: {
			'custom/no-duplicate-field-names': 'error',
			'custom/no-dead-daisyui-classes': 'error',
			'custom/no-clipped-row-action': 'error',
			'custom/no-clamped-tiered-table': 'error',
			'custom/no-inline-alert-action': 'error',
			'custom/page-header-width-matches-content': 'error',
			'custom/no-concurrent-remote-queries': 'error',
			'custom/definite-action-labels': 'error',
			'custom/no-svelte-element': 'error',
			'custom/no-asserted-route-param': 'error',
			'custom/no-interactive-await': 'error',
			'custom/require-await-catch': 'error'
		}
	},
	{
		// Interface copy is read from messages/en/<area>.json (#2099). Test
		// harnesses and fixtures are not interface. `allow` is CSS shown as an example.
		files: ['src/**/*.svelte'],
		ignores: ['**/*.test.svelte', '**/*Harness.svelte'],
		rules: {
			'custom/no-literal-ui-text': ['error', { allow: ['h1 { /* your styles here */ }'] }]
		}
	},
	{
		// A message key ends with its role (#2513); scripts/message-copy.spec.ts
		// checks each string against the rubric for that role.
		files: ['src/**/*.svelte', 'src/**/*.ts'],
		ignores: ['src/lib/paraglide/**', '**/*.spec.ts'],
		rules: { 'custom/message-key-role': 'error' }
	},
	{
		// Kit 3 rejects a hand-written name in a remote form (#2196). Test
		// harnesses mount a control without a real form around it.
		files: ['src/**/*.svelte'],
		ignores: ['**/*.test.svelte'],
		rules: { 'custom/no-manual-field-name': 'error' }
	},
	{
		// FileUpload is the one place the native picker lives.
		files: ['**/*.svelte'],
		ignores: ['src/lib/components/ui/Form/FileUpload.svelte'],
		rules: { 'custom/no-raw-file-input': 'error' }
	},
	{
		files: ['src/lib/remote/**/*.remote.ts'],
		rules: { 'custom/refresh-the-composed-query': 'error' }
	},
	{
		files: ['**/*.svelte', '**/*.svelte.ts'],
		rules: { 'custom/no-tracked-command-in-effect': 'error' }
	},
	{
		// Workers run in UTC, so a server-built email or file is the same mistake as a
		// template (#2509, #2537).
		files: ['**/*.svelte', 'src/**/*.ts'],
		ignores: ['**/*.spec.ts'],
		rules: { 'custom/club-time-dates': 'error' }
	},
	{
		// A list keyed by its own text throws on a repeat (#3275, #3284).
		files: ['**/*.svelte'],
		rules: { 'custom/each-key-unique': 'error' }
	},
	{
		// `_remote.ts` is the wrapper, so it is the one file that may import the
		// originals. Its spec mocks the module rather than importing from it.
		files: ['src/lib/remote/**/*.ts'],
		ignores: ['src/lib/remote/_remote.ts'],
		rules: { 'custom/no-unwrapped-remote-mutation': 'error' }
	},
	{
		files: ['src/lib/remote/*.remote.ts'],
		rules: { 'custom/audit-declared': 'error' }
	},
	{
		files: ['src/lib/remote/**/*.ts'],
		ignores: ['**/*.spec.ts'],
		rules: { 'custom/booking-terms-by-booker': 'error' }
	},
	{
		// Driver text is matched only in the helper; specs build errors with it.
		files: ['src/**/*.ts'],
		ignores: ['**/*.spec.ts', 'src/lib/server/db/constraint-errors.ts'],
		rules: { 'custom/no-driver-message-match': 'error' }
	},
	{
		files: ['src/lib/server/**/*.ts'],
		ignores: ['**/*.spec.ts'],
		rules: {
			'custom/no-db-transaction': 'error',
			'custom/stable-created-at-order': 'error',
			'custom/no-check-then-insert': 'error',
			'custom/no-unqualified-correlation': 'error'
		}
	},
	{
		// components/ui/ is the design system — primitives only, no domain knowledge.
		// Specs are allowed to reach for fixtures the primitive itself cannot.
		files: ['src/lib/components/ui/**/*.{ts,svelte}'],
		ignores: ['**/*.spec.ts'],
		rules: { 'custom/no-domain-imports-in-ui': 'error' }
	},
	{
		// Kit 3 removes `#lib` and requires an extension on every `#lib` import (#2199).
		// The block below repeats these patterns, because its own options replace them.
		files: ['src/**/*.{ts,svelte}', 'scripts/**/*.ts', 'e2e/**/*.ts'],
		rules: { 'no-restricted-imports': ['error', { patterns: IMPORT_PATTERNS }] }
	},
	{
		// A spec on Playwright's own `test` records nothing of what the browser
		// reported, so its flake leaves no error behind (#2433).
		files: ['e2e/**/*.e2e.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: IMPORT_PATTERNS,
					paths: [
						{
							name: '@playwright/test',
							importNames: ['test'],
							message: "Import test from './fixtures/test'."
						}
					]
				}
			]
		}
	},
	{
		// "Holds any position" and "has this role name" are not guards: a guard
		// names a capability, and the matrix in `#lib/config.js` says who holds it.
		// These helpers are deleted; this stops one coming back under its old name.
		files: ['src/**/*.{ts,svelte}'],
		ignores: ['**/*.spec.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: IMPORT_PATTERNS,
					paths: [GUARD_HELPERS]
				}
			]
		}
	},
	{
		// A module-scope import of a single-purpose SDK is initialised on the first
		// request of any page whose module graph reaches it, in every new isolate.
		// The poster renderer cost the home page 174 ms that way without drawing a
		// poster (#3158). Load these with `await import()` where they are used.
		files: ['src/**/*.ts'],
		ignores: ['**/*.spec.ts'],
		rules: {
			'@typescript-eslint/no-restricted-imports': [
				'error',
				{
					paths: ['@cf-wasm/og', '@cloudflare/puppeteer', 'twilio'].map((name) => ({
						name,
						allowTypeImports: true,
						message: `Load ${name} with \`await import('${name}')\` where it is used (#3158).`
					}))
				}
			]
		}
	},
	{
		// A component that reads the matrix works out access the guards may not
		// grant, and misses committee seats and shift roles (#3023). What a person
		// may do comes from the server's `explainAccess`.
		files: ['src/**/*.svelte'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: IMPORT_PATTERNS,
					paths: [
						GUARD_HELPERS,
						{
							name: '#lib/config.js',
							importNames: ['positions', 'grantsCapability', 'positionsGranting'],
							message:
								"Read a person's access from the server (explainAccess in #lib/server/access/why-can-act.ts), not the capability matrix."
						}
					]
				}
			]
		}
	},
	{
		// config.ts is the shared client/server vocabulary: 206 files import it
		// and 88 of them are `.svelte`, so anything it pulls in lands in the
		// browser bundle. The capability matrix lives there; the access
		// controller that evaluates it (`createAccessControl`) is built in
		// `src/lib/server/authorization.ts` precisely so better-auth stays out
		// of the client. A comment alone would not survive the first person who
		// finds it convenient to build the controller beside the matrix.
		files: ['src/lib/config.ts'],
		rules: {
			'no-restricted-imports': 'off',
			// The typescript-eslint variant, for `allowTypeImports`: a type-only
			// import emits nothing, and config.ts already has one
			// (`import type { CreditType }`) that is perfectly safe.
			'@typescript-eslint/no-restricted-imports': [
				'error',
				{
					patterns: [
						{
							group: ['better-auth', 'better-auth/*', '#lib/server', '#lib/server/*'],
							allowTypeImports: true,
							message:
								'config.ts is client-bundled. Build server-only things (the access controller, db access) in #lib/server instead.'
						}
					]
				}
			]
		}
	},
	{
		// Deliberately unscoped, like the contact rule below: the table is
		// append-only everywhere, specs included. The rule keeps its own
		// allow-list for `.insert()` — the finance module, `scripts/seed/`, and
		// specs, where seeding a balance describes a sale rather than recording one.
		files: ['**/*.{ts,svelte}'],
		rules: { 'custom/no-direct-financial-entry-writes': 'error' }
	},
	{
		// The private contact table has one access path. Unlike the rules above,
		// this one is deliberately NOT scoped to a folder and does NOT exempt
		// specs: the whole point is that no file anywhere reaches the table except
		// the service that guards it, and a spec that imported it directly would
		// be demonstrating exactly the leak the boundary exists to prevent. The
		// rule keeps its own allow-list.
		files: ['**/*.{ts,svelte}'],
		rules: { 'custom/no-contact-schema-imports': 'error' }
	}
);
