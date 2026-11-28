// Svelte wrapper for the autosave core (see autosaveCore.ts for the design and
// the known limitations). It mirrors the core's status and errors into `$state`
// so the trip page re-renders. All save logic lives in the core so that plain
// Vitest can test it. The one extra job here is the sign-in warning: when a
// save fails with 401, a toast tells the user not to leave the page.
import type { Trip } from '$lib/trip-engine';
import { t } from '$lib/i18n/store.svelte';
import { showToast } from '$lib/toast/store.svelte';
import { createAutosaveCore } from './autosaveCore';
import { isUnsaved, type SaveStatus } from './saveGuards';

export type { SaveStatus };

/** How long the sign-in warning stays. Longer than a normal toast: it has steps to read. */
const SIGNED_OUT_TOAST_MS = 15000;

export function createAutosave(
	tripId: string,
	getTrip: () => Trip,
	initialUpdatedAt: string | undefined
) {
	let status = $state<SaveStatus>('clean');
	let errors = $state<string[]>([]);
	let httpStatus = $state<number | null>(null);
	// The sign-in warning shows once for each autosave instance, not on every Retry.
	let warnedSignedOut = false;
	const core = createAutosaveCore(tripId, getTrip, initialUpdatedAt, {
		fetch: (input, init) => fetch(input, init),
		snapshot: (v) => $state.snapshot(v) as Trip,
		onChange: (s, e, code) => {
			status = s;
			errors = e;
			httpStatus = code;
			if (s === 'error' && code === 401 && !warnedSignedOut) {
				warnedSignedOut = true;
				showToast(t('save.signedOut'), { kind: 'danger', durationMs: SIGNED_OUT_TOAST_MS });
			}
		}
	});

	return {
		get status() {
			return status;
		},
		get errors() {
			return errors;
		},
		/** HTTP status of the last failed save; null after a network failure or a success. */
		get httpStatus() {
			return httpStatus;
		},
		/** Work is outstanding — used to guard navigation away from the page. */
		get busy() {
			return isUnsaved(status);
		},
		schedule: core.schedule,
		flush: core.flush,
		retry: core.retry,
		cancel: core.cancel,
		dispose: core.dispose,
		settled: core.settled
	};
}

export type Autosave = ReturnType<typeof createAutosave>;
