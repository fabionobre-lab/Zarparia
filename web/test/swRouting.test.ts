// The service worker cannot run in the test pool, so its routing decision lives
// in $lib/swRouting.ts. The source-text check below fails if a later edit of
// the worker drops the call. The worker loads with ?raw because tests run
// inside workerd, which has no node:fs.
import { describe, expect, it } from 'vitest';
import workerSource from '../src/service-worker.ts?raw';
import { mayServeHomeFallback } from '../src/lib/swRouting';

describe('mayServeHomeFallback', () => {
	it('allows the home page fallback for a navigation', () => {
		expect(mayServeHomeFallback('navigate')).toBe(true);
	});

	it.each(['cors', 'same-origin', 'no-cors', 'websocket', ''])(
		'refuses the home page fallback for mode %j',
		(mode) => {
			expect(mayServeHomeFallback(mode)).toBe(false);
		}
	);
});

describe('service worker wiring', () => {
	it('gates the home page fallback on the request mode', () => {
		expect(workerSource).toContain('mayServeHomeFallback(req.mode)');
	});
});
