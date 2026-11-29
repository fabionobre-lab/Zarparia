// Stage 1b lane B: the pure decisions behind the status stack on the trip
// page. The page wiring itself stays a live check (no Svelte plugin here).
import { describe, expect, it } from 'vitest';
import type { SaveStatus } from '../src/lib/trip/saveGuards';
import { offlineBarVisible, stackPinned } from '../src/lib/trip/stackState';

const ALL: SaveStatus[] = ['clean', 'pending', 'saving', 'saved', 'invalid', 'error', 'conflict'];

describe('stackPinned', () => {
	it('always pins in edit mode', () => {
		for (const s of ALL) expect(stackPinned(true, s)).toBe(true);
	});

	it('in view mode pins only while the user must see the stack', () => {
		const table: Record<SaveStatus, boolean> = {
			clean: false,
			pending: true,
			saving: true,
			saved: false,
			invalid: true,
			error: true,
			conflict: true
		};
		for (const s of ALL) expect(stackPinned(false, s), s).toBe(table[s]);
	});

	it('does not pin "Saved" in view mode (decision D3)', () => {
		expect(stackPinned(false, 'saved')).toBe(false);
	});
});

describe('offlineBarVisible', () => {
	it('never shows when online', () => {
		for (const s of ALL) {
			expect(offlineBarVisible(true, s, true)).toBe(false);
			expect(offlineBarVisible(false, s, true)).toBe(false);
		}
	});

	it('always shows offline in edit mode', () => {
		for (const s of ALL) expect(offlineBarVisible(true, s, false)).toBe(true);
	});

	it('in view mode shows offline only while an edit is unsaved (decision D2)', () => {
		const table: Record<SaveStatus, boolean> = {
			clean: false,
			pending: true,
			saving: true,
			saved: false,
			invalid: true,
			error: true,
			conflict: false
		};
		for (const s of ALL) expect(offlineBarVisible(false, s, false), s).toBe(table[s]);
	});

	it('shows for a failed checklist tick offline in view mode', () => {
		expect(offlineBarVisible(false, 'error', false)).toBe(true);
	});
});

describe('pinned implies mounted', () => {
	// The page mounts the stack when `canEdit && (editing || status !== 'clean')`
	// and publishes --status-h only when `canEdit && stackPinned(...)`. A
	// pinned stack must always be a mounted one, or a stale height leaks out.
	it('never pins the stack for a status that does not mount it', () => {
		for (const editing of [true, false])
			for (const s of ALL) {
				const mounted = editing || s !== 'clean';
				if (stackPinned(editing, s)) expect(mounted, `${editing} ${s}`).toBe(true);
			}
	});
});
