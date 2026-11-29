// Pure decisions for the status stack on the trip page. Plain TypeScript, so
// the Workers test pool (no Svelte plugin) can import and test them.
import { isUnsaved, type SaveStatus } from './saveGuards';

/**
 * True when the status stack must stay pinned to the top while the page
 * scrolls. In edit mode it is always pinned. In view mode it pins only while
 * the user must see it: a save waits, runs, failed, is invalid, or met a
 * conflict. After "Saved" in view mode the stack stays in the page flow and
 * scrolls away (owner decision D3, 2026-11-27).
 */
export function stackPinned(editing: boolean, status: SaveStatus): boolean {
	if (editing) return true;
	return (
		status === 'pending' ||
		status === 'saving' ||
		status === 'error' ||
		status === 'invalid' ||
		status === 'conflict'
	);
}

/**
 * True when the offline bar shows. It shows with no connection in edit mode,
 * and also in view mode while an edit is unsaved, for example a checklist
 * tick (owner decision D2, 2026-11-27). This matches the guide text.
 */
export function offlineBarVisible(editing: boolean, status: SaveStatus, online: boolean): boolean {
	if (online) return false;
	return editing || isUnsaved(status);
}
