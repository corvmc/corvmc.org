import { sentrySvelteKit } from '@sentry/sveltekit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';
// `loadEnv` from vite itself: `vitest/config` does not re-export it.
import { loadEnv } from 'vite';
import { playwright } from '@vitest/browser-playwright';
import { sveltekit } from '@sveltejs/kit/vite';
import kitConfig from './kit.config.js';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { assertNoTransactableStripeCredentials } from './e2e/stripe-guard.ts';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { browserPort, devOrigin, devPort, previewPort } from './scripts/lib/checkout-ports.ts';
import { previewCloudflareWorkers } from './scripts/lib/preview-cloudflare-workers.ts';
const dirname = import.meta.dirname;

/** A module of kit's client runtime, by real path: pnpm links the package. */
const kitClientModule = (file: string) =>
	path.join(
		fs.realpathSync(path.resolve(dirname, 'node_modules/@sveltejs/kit')),
		'src/runtime/client',
		file
	);

// The Sentry vite plugin names its release after the checked-out commit and
// injects that string into the browser bundle, which is why browser events
// carry a release and worker events do not: `initCloudflareSentryHandle` inits
// through `wrapRequestHandler`, which skips the `getFinalOptions` step that
// reads CF_VERSION_METADATA off the Worker env, and the Cloudflare SDK has no
// `globalThis.SENTRY_RELEASE` fallback either. Resolving the name once here and
// handing it to both the plugin and `define` is what keeps a server event's tag
// equal to the release its artifacts are uploaded under.
function resolveSentryRelease(): string | undefined {
	if (process.env.SENTRY_RELEASE) return process.env.SENTRY_RELEASE;
	try {
		return execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
			.toString()
			.trim();
	} catch {
		return undefined;
	}
}

const sentryRelease = resolveSentryRelease();

// Browser projects only. Vitest 5 sets `resolve.noExternal = true` on every
// non-client environment, and Kit's remote plugin evaluates each `.remote.ts` a
// component imports through the `ssr` runner, which then inlines CJS deps
// (`@opentelemetry/semantic-conventions`: "exports is not defined"). Tests here
// run in the browser, so `ssr` serves only that evaluation; Vite's own
// externalization is what it needs. A `configEnvironment` hook loses to
// vitest's post-order one, so this resets it once the config is resolved.
const ssrExternalsForBrowserTests = {
	name: 'corvmc:ssr-externals-for-browser-tests',
	configResolved(config: { environments: Record<string, { resolve: { noExternal: unknown } }> }) {
		const ssr = config.environments.ssr;
		if (ssr) ssr.resolve.noExternal = [];
	}
};

export default defineConfig({
	plugins: [
		// Before Kit's env plugin reads `.env` at configResolved: vite's loadEnv
		// lets process.env win, so this is what `$app/env` sees in `vite dev`.
		{
			name: 'corvmc:checkout-dev-origin',
			config(_, { command, isPreview }) {
				if (command !== 'serve' || isPreview || process.env.VITEST) return;
				const origin = devOrigin(dirname, loadEnv('development', dirname, '').ORIGIN);
				if (origin) process.env.ORIGIN = origin;
			}
		},
		// Not in the e2e build. `playwright.config.ts` puts SENTRY_ENVIRONMENT=ci in
		// the webServer env, which the build inherits, and `hooks.server.ts` already
		// runs the SDK `enabled: false` under it — so none of this is under test.
		// It is not free, though the cost is not where the hook counts suggest.
		// sentry-auto-instrumentation runs a `load` hook ~8k times and
		// sentry-sveltekit-browser-tracing-variant runs `resolveId` ~68k times, and
		// together those are worth about a second. The plugin also turns
		// `build.sourcemap` on (nothing else sets it here), and *that* is worth
		// 715 `.map` files: measured warm-to-warm, 18.8s/28MB with the plugin
		// against 17.5s/11MB without. CI uploads this build once and fans it out to
		// the e2e shards, so the 17MB matters more than the second does — and
		// sentry-vite-plugin was only ever going to warn twice that it has no auth
		// token to upload any of it with.
		...(process.env.SENTRY_ENVIRONMENT === 'ci'
			? []
			: [
					sentrySvelteKit({
						org: 'corvallis-music-collective',
						project: 'javascript-sveltekit',
						// Pinned rather than left to the plugin's own detection, so the
						// release it creates and the tag hooks.server.ts sets cannot drift.
						...(sentryRelease ? { release: { name: sentryRelease } } : {})
					})
				]),
		tailwindcss(),
		// The message catalog (messages/en.json). Its other options live in
		// project.inlang/paraglide.config.ts, shared with `pnpm messages:compile`.
		// The layout is set here because Paraglide's own default, `virtual-modules`,
		// leaves a `messages.js` only this plugin can resolve, which breaks anything
		// `tsx` runs outside Vite. One module per message tree-shakes the build;
		// dev and vitest would otherwise load all ~6,800 of them.
		paraglideVitePlugin({
			project: './project.inlang',
			outputStructure: process.env.NODE_ENV === 'production' ? 'message-modules' : 'locale-modules'
		}),
		sveltekit(kitConfig),
		previewCloudflareWorkers(),
		/**
		 * No `vite preview` in this repo may serve the app with a Stripe credential
		 * that can move real money (#667).
		 *
		 * `playwright.config.ts` pins the suite's own credentials, but it sets
		 * `reuseExistingServer` outside CI: a preview a developer already started
		 * with a live key in their shell gets adopted, and the config's env never
		 * applies. Only the server itself can refuse that, so it does — this is the
		 * same check, at the one point every preview passes through.
		 */
		{
			name: 'corvmc:no-transactable-stripe-in-preview',
			configurePreviewServer() {
				assertNoTransactableStripeCredentials(
					loadEnv('production', dirname, ''),
					'the preview server'
				);
			}
		}
	],
	// Read by hooks.server.ts. `null` rather than absent when nothing resolved:
	// the identifier has to be replaced in every build, or it is a ReferenceError
	// at import rather than an untagged event.
	define: {
		__SENTRY_RELEASE_NAME__: JSON.stringify(sentryRelease ?? null)
	},
	server: {
		// The main checkout keeps 5173; a worktree gets a port of its own, derived
		// from its path. See scripts/lib/checkout-ports.ts.
		port: devPort(dirname),
		// Never silently move up a port: landing on the next one up is how you end
		// up reading a sibling worktree's app and wondering where your change went.
		strictPort: true,
		// The local D1/KV SQLite files (and the e2e state dir) live under
		// `.wrangler/` and change on every write. Watched, each write is an HMR
		// event, and one a plugin maps to a module reloads the page (#1920).
		watch: { ignored: ['**/.wrangler/**'] },
		fs: {
			// Worktrees under .claude/worktrees/ symlink node_modules to the main
			// checkout. Vite's allow-list is rooted at the worktree, so requests that
			// resolve through the symlink to the real path 403 and the page never
			// hydrates. Allowing the realpath covers both layouts.
			allow: [dirname, fs.realpathSync(path.resolve(dirname, 'node_modules'))]
		}
	},
	preview: {
		// Same split, and the number playwright.config.ts serves the suite on.
		port: previewPort(dirname),
		strictPort: true
	},
	optimizeDeps: {
		// Vite's cold scan follows static imports only, so a dependency reached
		// solely by `await import()` is discovered when a test first renders it —
		// mid-run, which re-bundles and **reloads the browser**, and whatever file
		// was importing at that moment dies with "Failed to fetch dynamically
		// imported module" and zero failed tests. `scripts/optimize-deps.spec.ts`
		// keeps this list honest; see #1295.
		include: ['barcode-detector/pure', '@tiptap/core', '@tiptap/starter-kit']
	},
	test: {
		expect: {
			requireAssertions: true,
			// `expect.poll` and browser `expect.element` default to 1 s, which a
			// browser page starved by parallel specs overruns while still on its way
			// to the right answer (#3502). A poll that passes returns at once.
			poll: { timeout: 10_000 }
		},
		// CI gets a runner to itself and should use all of it. A developer machine
		// often carries several worktrees running their suites at once, and the
		// `server` project's vmForks pool is memory-hungry by design — a fresh VM
		// context per file. Unbounded, N concurrent suites each claim nearly every
		// core and the OOM killer takes one, which surfaces as `Worker exited
		// unexpectedly` rather than as anything to do with the tests.
		maxWorkers: process.env.CI ? undefined : Math.max(1, Math.floor(availableParallelism() / 2)),
		projects: [
			{
				extends: './vite.config.ts',
				plugins: [ssrExternalsForBrowserTests],
				resolve: {
					// Typed in src/kit-remote-query.d.ts; kit exports neither. Real paths, so
					// the spec loads the same module instances as kit's own imports.
					alias: {
						'kit-remote-query': kitClientModule('remote-functions/query/instance.svelte.js'),
						'kit-remote-shared': kitClientModule('remote-functions/shared.svelte.js')
					}
				},
				test: {
					name: 'client',
					// Per-checkout, because vitest's default (63315) is a fixed
					// constant every worktree would ask for at once — and unlike the
					// dev server this binds during `pnpm test:unit`, so two suites
					// collide without anyone starting a server. strictPort makes that
					// loud rather than letting one suite adopt another's browser.
					api: { port: browserPort(dirname), strictPort: true },
					browser: {
						// Substring, case-insensitive text matching, as vitest 4 did.
						locators: { exact: false },
						enabled: true,
						// Out of `src/`. The default is
						// `<test dir>/__screenshots__/<file>.svelte.spec.ts/`, whose last
						// segment is a *directory* named like a source file — and the grep
						// gates in `scripts/` glob `src/**` and read every path their globs
						// return, so one failed browser test surfaced as ten EISDIR failures
						// in two unrelated schema gates and cost a merge-queue slot. Only CI
						// hits it: `screenshotFailures` defaults to `!browser.ui`, and
						// `browser.ui` is on by default outside CI. `test-results/` is
						// already gitignored.
						screenshotDirectory: 'test-results/screenshots',
						provider: playwright(),
						instances: [
							{
								browser: 'chromium',
								headless: true
							}
						]
					},
					include: ['src/**/*.svelte.spec.{js,ts}'],
					exclude: ['src/lib/server/**']
				}
			},
			{
				extends: './vite.config.ts',
				resolve: {
					alias: {
						'cloudflare:workers': path.resolve(
							dirname,
							'src/lib/server/testing/cloudflare-workers.ts'
						)
					}
				},
				test: {
					name: 'server',
					environment: 'node',
					// The whole-tree invariant specs (`src/*.spec.ts`, `scripts/`) parse or read
					// every source file inside one `it` or `beforeAll`, and the cost grows with
					// the tree and with how loaded the runner is. The 5s default timed out on
					// CI in #1606 and #3378, the 10s hook default in #3387; a spec that walks a
					// tree needs no timeout of its own.
					testTimeout: 30_000,
					hookTimeout: 30_000,
					// Each test file gets a fresh VM context (so module + mock state stays
					// isolated), but node_modules load once per worker instead of once per
					// file. `drizzle-orm/sqlite-core` alone costs ~400ms to evaluate in a
					// cold process, which the default `forks` pool re-paid 136 times.
					pool: 'vmForks',
					// The VM context is per file but `process.env` is per process.
					setupFiles: ['./src/vitest-restore-tz.ts'],
					globalSetup: ['./src/lib/server/testing/vitest-global-setup.ts'],
					include: [
						'src/**/*.spec.{js,ts}',
						'scripts/**/*.spec.{js,ts}',
						// Helpers the e2e suite runs outside Playwright. `*.e2e.ts` does not
						// match `*.{test,spec}.ts`, so the Playwright specs stay out.
						'e2e/**/*.spec.{js,ts}',
						// The custom lint rules. They are the regression tests for whole
						// classes of layout defect, so they need tests of their own.
						'eslint-rules/**/*.spec.{js,ts}'
					],
					exclude: ['src/**/*.svelte.spec.{js,ts}'],
					server: {
						deps: {
							inline: ['bits-ui']
						}
					}
				}
			}
		]
	}
});
