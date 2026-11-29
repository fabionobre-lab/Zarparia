// Pure decisions for leaving the trip page with an edit in flight. Plain
// TypeScript, so the Workers test pool (no Svelte plugin) can import and test
// them. The page wiring itself stays a live check.
import type { SaveStatus } from './saveGuards';

export type LeaveAction = 'go' | 'ask' | 'wait';

/**
 * The one rule for an in-app leave, used on the direct path and on the result
 * of the wait.
 * - `go`: nothing is lost. Leave now.
 * - `ask`: the draft holds edits that the server does not have. Show the dialog.
 * - `wait`: a save is pending or running. Wait for its result, then decide again.
 *
 * `conflict` asks (owner decision D1, option 2, 2026-11-27): while audit item
 * U4-05 is open, this prompt is the only guard of the edits in the draft. This
 * rule does not change `isUnsaved`, the browser leave prompt or the
 * service-worker reload guard.
 */
export function leaveAction(status: SaveStatus): LeaveAction {
	switch (status) {
		case 'saved':
		case 'clean':
			return 'go';
		case 'pending':
		case 'saving':
			return 'wait';
		case 'error':
		case 'invalid':
		case 'conflict':
			return 'ask';
	}
}

/** A navigation that the page cancelled and can replay later. */
export interface LeaveTarget {
	url: URL;
	type: string;
	/** History steps of a Back or Forward press. Only set for `popstate`. */
	delta?: number;
}

export type LeaveStep = { kind: 'history'; delta: number } | { kind: 'goto' };

/**
 * How to replay a cancelled navigation (owner decision D4, option 1).
 * A Back or Forward press replays the same history step, so that no new entry
 * is pushed. SvelteKit undid the step when the page cancelled it. Every other
 * navigation goes to its URL.
 */
export function leaveStep(target: LeaveTarget): LeaveStep {
	if (target.type === 'popstate' && typeof target.delta === 'number' && target.delta !== 0) {
		return { kind: 'history', delta: target.delta };
	}
	return { kind: 'goto' };
}

/**
 * Time to wait for the replayed history step to start a navigation. If none
 * starts in this time, the page falls back to a `goto` that replaces the entry.
 */
export const HISTORY_REPLAY_TIMEOUT_MS = 1500;
