// Stage 1b lane C: the pure decisions behind leaving the trip page with an
// edit in flight. The page wiring and the browser history stay a live check.
import { describe, expect, it } from 'vitest';
import type { SaveStatus } from '../src/lib/trip/saveGuards';
import { isUnsaved } from '../src/lib/trip/saveGuards';
import { leaveAction, leaveStep, type LeaveAction } from '../src/lib/trip/leaveDecision';

describe('leaveAction', () => {
	const table: Record<SaveStatus, LeaveAction> = {
		clean: 'go',
		saved: 'go',
		pending: 'wait',
		saving: 'wait',
		error: 'ask',
		invalid: 'ask',
		// Owner decision D1, option 2: a conflict asks before an in-app leave.
		conflict: 'ask'
	};
	for (const [status, action] of Object.entries(table) as [SaveStatus, LeaveAction][]) {
		it(`${status} -> ${action}`, () => {
			expect(leaveAction(status)).toBe(action);
		});
	}

	it('D1 does not widen isUnsaved: conflict still does not count as unsaved', () => {
		expect(isUnsaved('conflict')).toBe(false);
	});
});

describe('leaveStep', () => {
	const url = new URL('https://example.test/trips');

	it('replays a Back press as the same history step', () => {
		expect(leaveStep({ url, type: 'popstate', delta: -1 })).toEqual({ kind: 'history', delta: -1 });
	});

	it('replays a Forward press as the same history step', () => {
		expect(leaveStep({ url, type: 'popstate', delta: 2 })).toEqual({ kind: 'history', delta: 2 });
	});

	it('goes to the URL for a link tap or a goto', () => {
		expect(leaveStep({ url, type: 'link' })).toEqual({ kind: 'goto' });
		expect(leaveStep({ url, type: 'goto' })).toEqual({ kind: 'goto' });
	});

	it('goes to the URL when a popstate has no usable delta', () => {
		expect(leaveStep({ url, type: 'popstate' })).toEqual({ kind: 'goto' });
		expect(leaveStep({ url, type: 'popstate', delta: 0 })).toEqual({ kind: 'goto' });
	});
});
