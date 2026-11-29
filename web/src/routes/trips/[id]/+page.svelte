<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import TripView from '$lib/TripView.svelte';
	import SharePanel from '$lib/SharePanel.svelte';
	import TripPhotosPanel from '$lib/TripPhotosPanel.svelte';
	import BottomBar from '$lib/nav/BottomBar.svelte';
	import type { IconName } from '$lib/nav/NavIcon.svelte';
	import { loc, type Trip } from '$lib/trip-engine';
	import type { TripPhoto } from '$lib/photos';
	import { createAutosave } from '$lib/trip/autosave.svelte';
	import { createHistory } from '$lib/trip/history.svelte';
	import { tripActions } from '$lib/nav/tripNav.svelte';
	import TripSettingsDrawer from '$lib/trip/TripSettingsDrawer.svelte';
	import { t } from '$lib/i18n/store.svelte';
	import ConfirmDialog from '$lib/dialog/ConfirmDialog.svelte';
	import OfflineBar from '$lib/trip/OfflineBar.svelte';
	import { isOnline } from '$lib/online.svelte';
	import { offlineBarVisible, stackPinned } from '$lib/trip/stackState';
	import { chipKey, createReconnectRetry } from '$lib/trip/saveGuards';
	import {
		HISTORY_REPLAY_TIMEOUT_MS,
		leaveAction,
		leaveStep,
		type LeaveTarget
	} from '$lib/trip/leaveDecision';
	let { data } = $props();

	let showShare = $state(false);
	let showPhotos = $state(false);
	let showSettings = $state(false);
	const canEdit = $derived(data.role === 'owner' || data.role === 'editor');

	// ── In-place editing (Phase 2 WYSIWYG) ──
	// The page owns a mutable copy of the loaded doc. TripView renders this copy
	// in BOTH modes, not just while editing, because a checklist tick also
	// mutates the doc and has to land somewhere that survives to the next save.
	// `autosave` debounces every mutation into one PUT and owns the single
	// `updated_at` baseline for the page.
	let draft = $state<Trip>(untrack(() => structuredClone(data.trip) as unknown as Trip));
	let autosave = $state(
		untrack(() => createAutosave(data.trip.id, () => draft, data.updatedAt))
	);
	// Document-level undo. Structural edits (insert/delete/duplicate/reorder)
	// can't be undone by the browser, so the draft keeps its own history; text
	// typed inside a field is still left to the field's native undo.
	let history = $state(
		untrack(() =>
			createHistory(
				() => draft,
				(t) => (draft = t)
			)
		)
	);
	// `?edit=1` opens straight into edit mode — how the creation wizard hands off,
	// so a brand-new trip lands you on the real itinerary ready to type rather
	// than on a form describing it.
	let editing = $state(
		untrack(
			() =>
				(data.role === 'owner' || data.role === 'editor') &&
				page.url.searchParams.get('edit') === '1'
		)
	);
	// Navigating between two trips re-runs `load` without remounting this
	// component, so re-seed the draft (and drop any scheduled save for the trip
	// we just left). Guarded on the id so an incidental re-run of `load` can
	// never discard unsaved edits to the trip already open.
	$effect(() => {
		const incoming = data.trip as unknown as Trip;
		untrack(() => {
			if (incoming.id === draft.id) return;
			reconnect.cancel();
			autosave.dispose();
			draft = structuredClone(incoming) as Trip;
			autosave = createAutosave(incoming.id, () => draft, data.updatedAt);
			history = createHistory(
				() => draft,
				(t) => (draft = t)
			);
			editing = false;
		});
	});

	// Only owners/editors write; for a viewer this stays undefined, which is also
	// what keeps their checklist ticks local-only (see TripView's `onedit` doc).
	const onedit = $derived(
		canEdit
			? (structural?: boolean) => {
					history.capture(structural);
					autosave.schedule();
				}
			: undefined
	);
	// Stepping the history is itself a change that has to reach the server.
	function doUndo() {
		if (history.undo()) autosave.schedule();
	}
	function doRedo() {
		if (history.redo()) autosave.schedule();
	}
	const onundo = $derived(canEdit ? doUndo : undefined);

	// Ctrl/⌘Z steps the document history — but only when focus is OUTSIDE an
	// editable field, where the browser's own per-field undo is what the user
	// means. Shift adds redo.
	function onWindowKeydown(e: KeyboardEvent) {
		if (!editing || !canEdit) return;
		if (e.key !== 'z' && e.key !== 'Z') return;
		if (!(e.metaKey || e.ctrlKey)) return;
		const el = document.activeElement as HTMLElement | null;
		if (el?.isContentEditable) return;
		const tag = el?.tagName;
		if (tag === 'INPUT' || tag === 'TEXTAREA') return;
		e.preventDefault();
		if (e.shiftKey) doRedo();
		else doUndo();
	}

	function toggleEditing() {
		if (editing) autosave.flush();
		editing = !editing;
	}

	// Bounded retry when the browser reports a connection. It reads the CURRENT
	// `autosave` (the page replaces that variable) and never uses an $effect on
	// the status: a device that says "online" while the PUT keeps failing would
	// loop without end. See saveGuards.ts.
	const reconnect = createReconnectRetry(() => autosave);
	function onReconnectSignal() {
		if (canEdit && isOnline()) reconnect.trigger();
	}
	// On `hidden` and `pagehide`, send a pending edit now: iOS can freeze or
	// end a hidden tab before the debounce fires. Best effort only. A frozen
	// page can suspend the request, and the time limit then ends it as `error`.
	// `flush()` does nothing when no edit is pending.
	function onVisibility() {
		if (document.visibilityState === 'visible') onReconnectSignal();
		else if (document.visibilityState === 'hidden') autosave.flush();
	}
	onDestroy(() => {
		reconnect.cancel();
		autosave.dispose();
	});

	// Don't leave a debounced edit unsaved on the way out. One rule decides every
	// in-app leave: `leaveAction` (leaveDecision.ts). A pending or running save
	// is waited for. If the draft still holds edits that the server does not
	// have (the save failed, the draft is invalid, or a conflict halted saving,
	// owner decision D1), ask first: `flush()` has nothing to send in those
	// states, so the edit would be lost with no sign. Leaving the site is covered
	// by `beforeunload` below. A cancelled Back or Forward press is replayed with
	// `window.history.go`, so no new entry is pushed (D4). Note: `history` in
	// this file is the undo store, so always write `window.history`.
	let leaveOpen = $state(false);
	let leaveTo: LeaveTarget | null = null;
	let leaveConfirmed = false;
	let leaveWaiting = false;
	// The latest navigation that the page cancelled during the wait. A second
	// tap during the wait replaces the first, so the last target wins.
	let pendingTarget: LeaveTarget | null = null;
	let replayTimer: ReturnType<typeof setTimeout> | null = null;
	let replayListener: (() => void) | null = null;
	let replayStarted = false;
	function clearReplayTimer() {
		if (replayTimer) clearTimeout(replayTimer);
		replayTimer = null;
		if (replayListener) window.removeEventListener('popstate', replayListener);
		replayListener = null;
	}
	function leaveNow(target: LeaveTarget) {
		leaveConfirmed = true;
		const step = leaveStep(target);
		if (step.kind === 'goto') {
			void goto(target.url);
			return;
		}
		// SvelteKit undid the cancelled step with its own `history.go(-delta)`.
		// Until that popstate arrives, the address bar still shows the target.
		// Replay the step only after it, so that `delta` counts from this page.
		replayStarted = false;
		clearReplayTimer();
		const replay = () => {
			replayListener = null;
			window.history.go(step.delta);
		};
		if (location.pathname === page.url.pathname) replay();
		else {
			replayListener = replay;
			window.addEventListener('popstate', replay, { once: true });
		}
		// Fall back (D4): if no navigation starts, go to the URL and replace the
		// current entry. The history then holds no extra forward entry either.
		// Known limit: if SvelteKit's own undo never arrived, the replaced entry
		// keeps this page's history index, and a later Forward to it can do
		// nothing.
		replayTimer = setTimeout(() => {
			replayTimer = null;
			if (replayListener) window.removeEventListener('popstate', replayListener);
			replayListener = null;
			if (replayStarted) return;
			const here = page.url.pathname;
			void goto(target.url, { replaceState: true }).finally(() => {
				// If that goto was aborted and the page did not change, open the
				// guard again, so that the next leave is decided by the rule.
				if (page.url.pathname === here) leaveConfirmed = false;
			});
		}, HISTORY_REPLAY_TIMEOUT_MS);
	}
	beforeNavigate((nav) => {
		const { cancel, willUnload, to } = nav;
		autosave.flush();
		if (leaveConfirmed) {
			replayStarted = true;
			if (replayListener) window.removeEventListener('popstate', replayListener);
			replayListener = null;
			return;
		}
		if (willUnload || !to) return;
		if (to.url.pathname === page.url.pathname) return;
		const action = leaveAction(autosave.status);
		if (action === 'go') {
			pendingTarget = null;
			return;
		}
		cancel();
		const target: LeaveTarget = {
			url: to.url,
			type: nav.type,
			delta: nav.type === 'popstate' ? nav.delta : undefined
		};
		if (action === 'ask') {
			// A newer target replaces a waiting one, so the wait result cannot
			// override this answer.
			pendingTarget = null;
			leaveTo = target;
			leaveOpen = true;
			return;
		}
		// `wait`: the save that `flush()` just started has not finished. Leaving
		// now would drop the edit if that save fails. Wait for the result (a hung
		// request ends as `error` after the time limit), then go on or ask.
		pendingTarget = target;
		if (leaveWaiting) return;
		leaveWaiting = true;
		void autosave.settled().then((result) => {
			leaveWaiting = false;
			const latest = pendingTarget;
			pendingTarget = null;
			if (!latest) return;
			if (leaveAction(result) === 'go') leaveNow(latest);
			else {
				leaveTo = latest;
				leaveOpen = true;
			}
		});
	});
	afterNavigate(() => {
		leaveConfirmed = false;
		clearReplayTimer();
	});
	onDestroy(clearReplayTimer);
	function confirmLeave() {
		if (leaveTo) leaveNow(leaveTo);
	}
	$effect(() => {
		if (!autosave.busy) return;
		const handler = (e: BeforeUnloadEvent) => e.preventDefault();
		window.addEventListener('beforeunload', handler);
		return () => window.removeEventListener('beforeunload', handler);
	});

	const saveLabel = $derived.by(() => {
		const key = chipKey(autosave.status, isOnline());
		return key ? t(key) : '';
	});
	// Height of the sticky status block, so the day strip can sit below it.
	let statusH = $state(0);

	// Mobile bottom bar: Trips · (Share if owner) · (Edit if canEdit) · More.
	// The More sheet carries every secondary per-trip action: Print and Add to
	// calendar (published by TripView, which owns the plan selection the ICS is
	// built from), plus Photos and Settings.
	type BarItem = {
		id: string;
		label: string;
		icon: IconName;
		href?: string;
		onclick?: () => void;
		current?: boolean;
	};
	const barItems = $derived<BarItem[]>([
		{ id: 'trips', label: t('nav.trips'), icon: 'trips', href: '/' },
		...(data.role === 'owner'
			? [
					{
						id: 'share',
						label: t('nav.share'),
						icon: 'share' as IconName,
						onclick: () => (showShare = !showShare),
						current: showShare
					}
				]
			: []),
		...(canEdit
			? [
					{
						id: 'edit',
						label: editing ? t('tripbar.doneEditing') : t('nav.edit'),
						icon: 'edit' as IconName,
						onclick: toggleEditing,
						current: editing
					}
				]
			: [])
	]);
	// The desktop control bar is hidden below 960px, so Photos and Settings reach
	// mobile through the bottom bar's More sheet.
	const barMoreRows = $derived(
		[
			// Published by TripView — the ICS is built from its own plan selection,
			// so the page can't construct it itself.
			...(tripActions()?.printHref
				? [
						{
							id: 'print',
							label: t('tripbar.print'),
							icon: 'print' as IconName,
							onclick: () => goto(tripActions()!.printHref!)
						}
					]
				: []),
			...(tripActions()
				? [
						{
							id: 'calendar',
							label: t('tripbar.calendar'),
							icon: 'calendar' as IconName,
							onclick: () => tripActions()!.downloadIcs()
						}
					]
				: []),
			...(canEdit
				? [
						{
							id: 'photos',
							label: t('tripbar.photos'),
							icon: 'photos' as IconName,
							onclick: () => (showPhotos = !showPhotos)
						},
						{
							id: 'settings',
							label: t('tripbar.settings'),
							icon: 'edit' as IconName,
							onclick: () => (showSettings = !showSettings)
						}
					]
				: [])
		]
	);

	// Photos load client-side only (SSR of a big trip's strips exceeds the
	// Workers CPU limit) and are refetched after any mutation (import, move,
	// delete) — the API is the source of truth.
	let photos = $state<TripPhoto[]>([]);
	$effect(() => {
		data.trip.id;
		photos = [];
		refreshPhotos();
	});
	async function refreshPhotos() {
		try {
			const res = await fetch(`/api/trips/${data.trip.id}/photos`);
			if (res.ok) photos = ((await res.json()) as { photos: TripPhoto[] }).photos;
		} catch {
			// keep the current list; next navigation reloads it anyway
		}
	}

	// Mirrors TripView's internal language selection so the document title
	// tracks the language the visitor is currently viewing.
	let lang = $state(untrack(() => (data.trip as unknown as Trip).defaultLanguage));
	$effect(() => {
		// Re-seed when navigating to a different trip (component below remounts via #key).
		data.trip.id;
		lang = (data.trip as unknown as Trip).defaultLanguage || (data.trip as unknown as Trip).languages[0];
	});
	const pageTitle = $derived(`${loc(draft, draft.title, lang)} — Zarparia`);
</script>

<svelte:head>
	<title>{pageTitle}</title>
</svelte:head>

<svelte:window onkeydown={onWindowKeydown} ononline={onReconnectSignal} onpagehide={() => autosave.flush()} />
<svelte:document onvisibilitychange={onVisibility} />

<!-- --status-h is the height of the PINNED stack only. An unpinned or absent
     stack gives 0px, so the day strip in TripView sits at the top. -->
<div
	class="page"
	class:editing
	style:--status-h="{canEdit && stackPinned(editing, autosave.status) ? statusH : 0}px"
>
	<div class="bar">
		<a class="back" href="/">{t('tripbar.allTrips')}</a>
		<div class="actions">
			{#if data.role === 'owner'}
				<button class="btn" onclick={() => (showShare = !showShare)}>{showShare ? t('tripbar.close') : t('tripbar.share')}</button>
			{:else}
				<span class="role">{t('tripbar.shared')} · {data.role === 'editor' ? t('role.canEdit') : t('role.viewOnly')}</span>
			{/if}
			{#if canEdit}
				<button class="btn" onclick={() => (showPhotos = !showPhotos)}>{showPhotos ? t('tripbar.close') : t('tripbar.photos')}</button>
				<button class="btn" class:on={showSettings} onclick={() => (showSettings = !showSettings)} aria-pressed={showSettings}>{t('tripbar.settings')}</button>
				<button class="btn btn-edit" class:on={editing} onclick={toggleEditing} aria-pressed={editing}>
					{editing ? t('tripbar.doneEditing') : t('tripbar.edit')}
				</button>
			{/if}
		</div>
	</div>

	{#if canEdit && (editing || autosave.status !== 'clean')}
		<!-- Pinned (sticky) in edit mode, and in view mode while a save waits,
		     runs, failed, is invalid or met a conflict, so the save chip, Retry and
		     the banners stay in view (audit U4-02). After "Saved" in view mode the
		     stack stays in the page flow and scrolls away (decision D3). -->
		<div class="status-stack" class:pinned={stackPinned(editing, autosave.status)} bind:clientHeight={statusH}>
			{#if offlineBarVisible(editing, autosave.status, isOnline())}
				<OfflineBar />
			{/if}
			<div class="editbar">
				{#if saveLabel}
					<span class="save-chip s-{autosave.status}" aria-live="polite">{saveLabel}</span>
				{/if}
				{#if autosave.status === 'error'}
					<button class="retry" onclick={() => autosave.retry()}>{t('save.retry')}</button>
				{/if}
				{#if editing}
					<!-- Also reachable with Ctrl/⌘Z, but touch has no keyboard and the
					     shortcut is invisible — so the buttons are the real affordance. -->
					<span class="undo-group">
						<button class="undo-btn" onclick={doUndo} disabled={!history.canUndo} title={t('common.undo')} aria-label={t('common.undo')}>↶</button>
						<button class="undo-btn" onclick={doRedo} disabled={!history.canRedo} title={t('common.redo')} aria-label={t('common.redo')}>↷</button>
					</span>
					{#if isOnline() && autosave.status !== 'error' && autosave.status !== 'conflict'}
						<span class="edit-hint">{t('edit.hint')}</span>
					{/if}
				{/if}
			</div>

			{#if autosave.status === 'conflict'}
				<div class="banner banner-conflict" role="alert">
					<strong>{t('save.conflict')}</strong>
					<p>{t('save.conflictBody')}</p>
					<button class="btn" onclick={() => window.location.reload()}>{t('save.reload')}</button>
				</div>
			{/if}

			{#if autosave.status === 'invalid' && autosave.errors.length}
				<div class="banner banner-invalid" role="alert">
					<strong>{t('save.invalidBody')}</strong>
					<ul>{#each autosave.errors as e (e)}<li>{e}</li>{/each}</ul>
				</div>
			{/if}
		</div>
	{/if}

	<ConfirmDialog
		bind:open={leaveOpen}
		title={t('leave.title')}
		body={t('leave.body')}
		confirmLabel={t('leave.confirm')}
		cancelLabel={t('leave.stay')}
		onconfirm={confirmLeave}
	/>

	{#if showShare && data.role === 'owner'}
		<SharePanel tripId={data.trip.id} tripTitle={loc(draft, draft.title, lang)} />
	{/if}

	{#if showPhotos && canEdit}
		<TripPhotosPanel tripId={data.trip.id} onImported={refreshPhotos} />
	{/if}

	{#key data.trip.id}
		<TripView
			trip={draft}
			bind:lang
			{photos}
			photosEditable={canEdit}
			onphotoschanged={refreshPhotos}
			edit={editing && canEdit}
			{onedit}
			{onundo}
			printHref={`/trips/${data.trip.id}/print?lang=${lang}`}
			actionsInMoreSheet
		/>
	{/key}

	{#if canEdit}
		<TripSettingsDrawer trip={draft} bind:open={showSettings} {onedit} />
	{/if}

	<BottomBar user={data.user} items={barItems} moreRows={barMoreRows} />
</div>

<style>
	.page {
		padding: 1rem 0.5rem 2rem;
		min-height: calc(100vh - 60px);
		background: var(--surface-sunken);
	}
	.bar {
		max-width: 430px;
		margin: 0 auto 0.75rem;
		display: flex;
		justify-content: space-between;
		align-items: center;
		font-family: var(--font-ui);
	}
	/* On mobile the bottom app bar carries All trips / Share / Edit / Photos, so
	   the top action row is redundant — hide it below the desktop breakpoint. */
	@media (max-width: 959.98px) {
		.bar {
			display: none;
		}
	}
	/* Match the full-bleed trip shell so the control bar spans the same width as
	   the itinerary below it (was capped at 1060px alongside the old centred
	   shell). */
	@media (min-width: 960px) {
		.bar {
			max-width: none;
		}
	}
	.actions {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	.back,
	.btn {
		font-size: 0.85rem;
		text-decoration: none;
		color: var(--accent-strong);
		font-family: var(--font-ui);
	}
	.btn {
		border: 1px solid var(--hairline-strong);
		border-radius: var(--radius-button);
		padding: 0.3rem 0.8rem;
		background: var(--surface);
		cursor: pointer;
	}
	.btn.on {
		border-color: var(--accent-text);
		background: color-mix(in srgb, var(--accent-text) 12%, transparent);
	}
	.role {
		font-size: 0.72rem;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--pill-warn-fg);
		background: var(--pill-warn-bg);
		border-radius: var(--radius-pill);
		padding: 0.2rem 0.6rem;
	}

	/* ── Edit-mode status row ──
	   Lives outside .bar because .bar is desktop-only: on mobile the edit toggle
	   is in the bottom app bar, but the save state still has to be visible. */
	.status-stack,
	.editbar,
	.banner {
		max-width: 430px;
		margin: 0 auto 0.6rem;
		font-family: var(--font-ui);
	}
	@media (min-width: 960px) {
		.status-stack,
		.editbar,
		.banner {
			max-width: none;
		}
	}
	/* In the page flow by default. With .pinned it stays at the top while the
	   page scrolls. Its pinned height is published as --status-h, and the day
	   strip in TripView sits below it. The z-index is above the day strip
	   (1000) and below the photo lightbox (1040). The height limit keeps a long
	   invalid list from covering the screen: the stack scrolls inside. */
	.status-stack {
		position: static;
		max-height: 40vh;
		max-height: 40dvh;
		overflow-x: hidden;
		overflow-y: auto;
		background: var(--surface-sunken);
		padding: 0.3rem 0;
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
	}
	.status-stack.pinned {
		position: sticky;
		top: 0;
		z-index: 1001;
	}
	/* A long word in an invalid message wraps, so the stack never scrolls
	   sideways. */
	.status-stack li {
		overflow-wrap: anywhere;
	}
	.status-stack > .editbar,
	.status-stack > .banner {
		margin: 0;
		max-width: none;
	}
	.editbar {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}
	.save-chip {
		font-size: 0.7rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		border-radius: var(--radius-pill);
		padding: 0.2rem 0.6rem;
		background: var(--surface);
		border: 1px solid var(--hairline-strong);
		color: var(--text-muted);
		white-space: nowrap;
	}
	.save-chip.s-saved {
		color: var(--add-fg);
		background: var(--add-bg);
		border-color: transparent;
	}
	.save-chip.s-error,
	.save-chip.s-conflict,
	.save-chip.s-invalid {
		color: var(--warn-fg);
		background: var(--warn-bg);
		border-color: transparent;
	}
	.edit-hint {
		font-size: 0.75rem;
		color: var(--text-muted);
	}
	.undo-group {
		display: inline-flex;
		gap: 0.25rem;
	}
	.undo-btn {
		font-family: var(--font-ui);
		font-size: 0.9rem;
		line-height: 1;
		color: var(--accent-strong);
		background: var(--surface);
		border: 1px solid var(--hairline-strong);
		border-radius: var(--radius-button);
		min-width: 32px;
		min-height: 28px;
		cursor: pointer;
	}
	.undo-btn:disabled {
		opacity: 0.35;
		cursor: default;
	}
	.retry {
		font-size: 0.75rem;
		font-family: var(--font-ui);
		color: var(--accent-strong);
		background: none;
		border: none;
		padding: 0;
		text-decoration: underline;
		cursor: pointer;
	}
	.banner {
		border-radius: var(--radius-md);
		padding: 0.6rem 0.8rem;
		font-size: 0.8rem;
		line-height: 1.45;
	}
	.banner strong {
		display: block;
		margin-bottom: 0.2rem;
	}
	.banner p {
		margin: 0 0 0.5rem;
	}
	.banner ul {
		margin: 0.2rem 0 0;
		padding-left: 1.1rem;
	}
	.banner-conflict {
		background: var(--warn-bg);
		color: var(--warn-fg);
		border-left: 2.5px solid var(--warn-bar);
	}
	.banner-invalid {
		background: var(--note-bg);
		color: var(--note-fg);
	}
</style>
