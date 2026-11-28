// Routing decisions for the service worker, kept here so that tests can run
// them. The worker itself cannot run in the test pool.

/**
 * True when the worker can answer a failed request with the cached home page.
 *
 * Only a page navigation can show an HTML page. Any other fetch, for example a
 * SvelteKit `__data.json` read, parses the body as data. An HTML body there
 * gives `SyntaxError: Unexpected token '<'`. So a non-navigation fetch must fail
 * as a real network error, and SvelteKit then handles that error.
 */
export function mayServeHomeFallback(mode: string): boolean {
	return mode === 'navigate';
}
