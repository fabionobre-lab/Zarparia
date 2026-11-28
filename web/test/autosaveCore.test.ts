// zarparia-U4-04 Stage 1, round 2: the autosave core with a fake network.
// The core is plain TypeScript (the Svelte wrapper only mirrors its state), so
// the Workers test pool can run it. The page wiring (beforeNavigate, listeners)
// still has no automatic test: the live check covers it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAutosaveCore } from '../src/lib/trip/autosaveCore';
import {
	GET_TIMEOUT_MS,
	MAX_LOST_BODIES,
	PUT_TIMEOUT_MS,
	hasUnsavedEdits
} from '../src/lib/trip/saveGuards';
import type { Trip } from '../src/lib/trip-engine';

function makeTrip(title = 'Test Trip'): Trip {
	return {
		id: 'test-trip',
		title: { en: title },
		languages: ['en'],
		defaultLanguage: 'en',
		segments: [
			{
				id: 'seg',
				title: { en: 'Segment' },
				plans: [
					{
						id: 'main',
						days: [
							{
								date: '2026-01-01',
								title: { en: 'Day 1' },
								blocks: [{ time: '09:00', title: { en: 'Block' } }]
							}
						]
					}
				]
			}
		]
	} as unknown as Trip;
}

type Call = { url: string; init?: RequestInit };
const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function setup(handler: (call: Call, n: number) => Promise<Response>, trip = makeTrip()) {
	const calls: Call[] = [];
	const changes: { status: string; httpStatus: number | null }[] = [];
	const core = createAutosaveCore('test-trip', () => trip, 'U0', {
		fetch: (url, init) => {
			const call = { url, init };
			calls.push(call);
			return handler(call, calls.length);
		},
		snapshot: (v) => structuredClone(v),
		onChange: (status, _errors, httpStatus) => changes.push({ status, httpStatus })
	});
	return { core, calls, trip, changes };
}

const puts = (calls: Call[]) => calls.filter((c) => c.init?.method === 'PUT');
const gets = (calls: Call[]) => calls.filter((c) => !c.init?.method || c.init.method === 'GET');
const isPut = (call: Call) => call.init?.method === 'PUT';
/** A fetch that never answers, and rejects when its signal aborts. */
const hang = (call: Call) =>
	new Promise<Response>((_resolve, reject) => {
		call.init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
	});
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe('autosave core', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('saves, adopts the new baseline and sends it on the next save', async () => {
		const { core, calls, trip } = setup(async (_c, n) => json({ updatedAt: `U${n}` }));
		core.schedule(0);
		await tick();
		expect(core.status).toBe('saved');
		trip.title = { en: 'Changed' };
		core.schedule(0);
		await tick();
		const second = puts(calls)[1].init!.headers as Record<string, string>;
		expect(second['x-base-updated-at']).toBe('U1');
		core.dispose();
	});

	it('gives each PUT a time limit and ends a hung save as error', async () => {
		const { core, calls } = setup(
			(call) =>
				new Promise((_resolve, reject) => {
					call.init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
				})
		);
		core.schedule(0);
		await tick();
		expect(core.status).toBe('saving');
		await tick(PUT_TIMEOUT_MS - 1);
		expect(core.status).toBe('saving');
		await tick(1);
		expect(core.status).toBe('error');
		expect(calls[0].init!.signal).toBeInstanceOf(AbortSignal);
		core.dispose();
	});

	describe('settled()', () => {
		it('resolves at once when nothing is pending', async () => {
			const { core } = setup(async () => json({}));
			await expect(core.settled()).resolves.toBe('clean');
		});

		it('waits for a flushed save and resolves with the result', async () => {
			let release!: (r: Response) => void;
			const { core } = setup(() => new Promise((r) => (release = r)));
			core.schedule();
			core.flush();
			const p = core.settled();
			let done = false;
			void p.then(() => (done = true));
			await tick();
			expect(done).toBe(false);
			release(json({ updatedAt: 'U1' }));
			await expect(p).resolves.toBe('saved');
			core.dispose();
		});

		it('resolves with error when the save fails', async () => {
			const { core } = setup(async () => {
				throw new TypeError('network');
			});
			core.schedule();
			core.flush();
			await expect(core.settled()).resolves.toBe('error');
			core.dispose();
		});

		it('does not resolve while an edit made during the save is still to be sent', async () => {
			const releases: ((r: Response) => void)[] = [];
			const { core, trip } = setup(() => new Promise((r) => releases.push(r)));
			core.schedule(0);
			await tick();
			trip.title = { en: 'Edited while saving' };
			core.schedule(0);
			await tick(); // timer fires while the first PUT is in flight: rerun is set
			const p = core.settled();
			let result: string | null = null;
			void p.then((s) => (result = s));
			releases[0](json({ updatedAt: 'U1' }));
			await tick();
			expect(result).toBeNull(); // the second PUT has not finished
			await tick();
			releases[1](json({ updatedAt: 'U2' }));
			await expect(p).resolves.toBe('saved');
			expect(releases).toHaveLength(2);
			core.dispose();
		});
	});

	describe('dispose', () => {
		it('stops a disposed instance: no status change, no unsaved flag, no new timer', async () => {
			let fail!: () => void;
			const { core, calls } = setup(
				() => new Promise((_r, reject) => (fail = () => reject(new TypeError('network'))))
			);
			core.schedule(0);
			await tick();
			expect(hasUnsavedEdits()).toBe(true);
			core.dispose();
			expect(hasUnsavedEdits()).toBe(false);
			fail();
			await tick(60_000);
			expect(core.status).toBe('saving'); // frozen at dispose
			expect(hasUnsavedEdits()).toBe(false);
			core.schedule(0);
			await tick(60_000);
			expect(calls).toHaveLength(1);
		});

		it('does not touch the draft with ids from a response that arrives after dispose', async () => {
			let release!: (r: Response) => void;
			const { core, trip } = setup(() => new Promise((r) => (release = r)));
			core.schedule(0);
			await tick();
			core.dispose();
			const withIds = makeTrip();
			(withIds.segments[0].plans[0].days[0] as { id?: string }).id = 'minted';
			release(json({ updatedAt: 'U1', doc: withIds }));
			await tick();
			expect((trip.segments[0].plans[0].days[0] as { id?: string }).id).toBeUndefined();
		});

		it('does not write ids into the draft when disposed during the 409 check', async () => {
			let releaseJson!: (v: unknown) => void;
			const sent: string[] = [];
			const { core, trip } = setup(async (call, n) => {
				if (call.init?.method === 'PUT') {
					sent.push(call.init.body as string);
					if (n === 1) throw new TypeError('response lost');
					return json({ error: 'changed' }, 409);
				}
				return {
					ok: true,
					json: () => new Promise((r) => (releaseJson = r))
				} as unknown as Response;
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick(); // PUT2 got 409; the GET is waiting for its body
			const stored = JSON.parse(sent[0]);
			stored.segments[0].plans[0].days[0].id = 'minted';
			core.dispose();
			releaseJson({ doc: stored, updatedAt: 'U2' });
			await tick();
			expect((trip.segments[0].plans[0].days[0] as { id?: string }).id).toBeUndefined();
		});

		it('settled() on a disposed instance resolves at once', async () => {
			const { core } = setup(() => new Promise(() => {}));
			core.schedule(0);
			await tick();
			core.dispose();
			await expect(core.settled()).resolves.toBe('saving');
		});

		it('resolves waiters when disposed', async () => {
			const { core } = setup(() => new Promise(() => {}));
			core.schedule(0);
			await tick();
			const p = core.settled();
			core.dispose();
			await expect(p).resolves.toBe('saving');
		});
	});

	it('ends as error, and settles, when the save throws before the request', async () => {
		const core = createAutosaveCore('test-trip', () => makeTrip(), 'U0', {
			fetch: async () => json({}),
			snapshot: () => {
				throw new Error('snapshot failed');
			}
		});
		core.schedule(0);
		await tick();
		expect(core.status).toBe('error');
		await expect(core.settled()).resolves.toBe('error');
		core.dispose();
	});

	describe('409 after a lost response', () => {
		function lostThenConflict(getDoc: (sentBodies: string[]) => unknown, edit?: (t: Trip) => void) {
			const sent: string[] = [];
			const { core, calls, trip } = setup(async (call, n) => {
				if (call.init?.method === 'PUT') {
					sent.push(call.init.body as string);
					if (n === 1) throw new TypeError('response lost');
					if (n === 2) return json({ error: 'changed' }, 409);
					return json({ updatedAt: 'U3' });
				}
				return json({ doc: getDoc(sent), updatedAt: 'U2' });
			});
			return { core, calls, trip, sent, edit };
		}

		it('adopts the stored doc when it equals the retried body', async () => {
			const t = lostThenConflict((sent) => JSON.parse(sent[0]));
			t.core.schedule(0);
			await tick();
			expect(t.core.status).toBe('error');
			t.core.retry();
			await tick();
			expect(t.core.status).toBe('saved');
			expect(puts(t.calls)).toHaveLength(2);
			t.core.dispose();
		});

		it('adopts the baseline and re-sends newer edits when the lost PUT had landed', async () => {
			const t = lostThenConflict((sent) => JSON.parse(sent[0]));
			t.core.schedule(0);
			await tick();
			t.trip.title = { en: 'Newer edit' };
			t.core.retry();
			await tick(); // PUT2 -> 409 -> GET -> lost -> rerun is scheduled
			await tick(10); // the rerun timer fires: PUT3
			expect(t.core.status).toBe('saved');
			const third = puts(t.calls)[2];
			expect((third.init!.headers as Record<string, string>)['x-base-updated-at']).toBe('U2');
			expect(JSON.parse(third.init!.body as string).title.en).toBe('Newer edit');
			t.core.dispose();
		});

		it('reports a conflict when the stored doc matches neither body', async () => {
			const t = lostThenConflict(() => ({ ...makeTrip('Someone else wrote this') }));
			t.core.schedule(0);
			await tick();
			t.core.retry();
			await tick();
			expect(t.core.status).toBe('conflict');
			t.core.dispose();
		});

		it('reports a conflict on a 409 when no earlier PUT was lost', async () => {
			const { core, calls } = setup(async () => json({ error: 'changed' }, 409));
			core.schedule(0);
			await tick();
			expect(core.status).toBe('conflict');
			expect(calls.filter((c) => !c.init?.method || c.init.method === 'GET')).toHaveLength(0);
			core.dispose();
		});
	});

	describe('409 check: Stage 1b', () => {
		it('re-sends, with no conflict, when the first of two failed PUTs had landed', async () => {
			// PUT1 commits but its response is lost. PUT2 fails before the server.
			// PUT3 gets 409. The stored doc is the PUT1 body. One slot would hold
			// only the PUT2 body and end in a false conflict.
			const sent: string[] = [];
			let putN = 0;
			const { core, calls, trip } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					sent.push(call.init!.body as string);
					if (putN <= 2) throw new TypeError('network');
					if (putN === 3) return json({ error: 'changed' }, 409);
					return json({ updatedAt: 'U4' });
				}
				return json({ doc: JSON.parse(sent[0]), updatedAt: 'U2' });
			});
			core.schedule(0);
			await tick();
			trip.title = { en: 'Second edit' };
			core.retry();
			await tick();
			expect(core.status).toBe('error');
			trip.title = { en: 'Third edit' };
			core.retry();
			await tick(); // PUT3 -> 409 -> GET -> lost -> rerun
			await tick(10); // PUT4
			expect(core.status).toBe('saved');
			expect(puts(calls)).toHaveLength(4);
			const fourth = puts(calls)[3];
			expect((fourth.init!.headers as Record<string, string>)['x-base-updated-at']).toBe('U2');
			expect(JSON.parse(fourth.init!.body as string).title.en).toBe('Third edit');
			core.dispose();
		});

		it('ends as error, never conflict, when the 409 GET never answers', async () => {
			let putN = 0;
			const { core, calls } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					if (putN === 1) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				return hang(call);
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick();
			expect(core.status).toBe('saving');
			expect(gets(calls)).toHaveLength(1);
			await tick(GET_TIMEOUT_MS - 1);
			expect(core.status).toBe('saving');
			await tick(1);
			expect(core.status).toBe('error');
			core.dispose();
		});

		it('gives the GET its own signal, not the signal of the PUT', async () => {
			let putN = 0;
			const { core, calls } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					if (putN === 1) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				return json({ error: 'boom' }, 500);
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick();
			const put2 = puts(calls)[1];
			const get = gets(calls)[0];
			expect(get.init!.signal).toBeInstanceOf(AbortSignal);
			expect(get.init!.signal).not.toBe(put2.init!.signal);
			core.dispose();
		});

		it('ends as error when the 409 GET returns status 500', async () => {
			let putN = 0;
			const { core } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					if (putN === 1) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				return json({ error: 'boom' }, 500);
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick();
			expect(core.status).toBe('error');
			core.dispose();
		});

		it('ends as error when the 409 GET lacks doc or updatedAt', async () => {
			let putN = 0;
			const { core } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					if (putN === 1) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				return json({ doc: makeTrip() });
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick();
			expect(core.status).toBe('error');
			core.dispose();
		});

		it('reports a conflict when the 409 GET returns a different doc', async () => {
			let putN = 0;
			const { core } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					if (putN === 1) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				return json({ doc: makeTrip('Someone else'), updatedAt: 'U9' });
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick();
			expect(core.status).toBe('conflict');
			core.dispose();
		});

		it('unknown, then lost: keeps the failed bodies after a failed check, and re-sends later', async () => {
			const sent: string[] = [];
			let putN = 0;
			let getN = 0;
			const { core, calls, trip } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					sent.push(call.init!.body as string);
					if (putN === 1) throw new TypeError('network');
					if (putN <= 3) return json({ error: 'changed' }, 409);
					return json({ updatedAt: 'U5' });
				}
				getN += 1;
				if (getN === 1) throw new TypeError('network');
				return json({ doc: JSON.parse(sent[0]), updatedAt: 'U2' });
			});
			core.schedule(0);
			await tick();
			trip.title = { en: 'Edit after the failure' };
			core.retry();
			await tick(); // PUT2 -> 409 -> GET fails -> unknown
			expect(core.status).toBe('error');
			core.retry();
			await tick(); // PUT3 -> 409 -> GET returns the PUT1 body -> lost -> rerun
			await tick(10); // PUT4
			expect(core.status).toBe('saved');
			expect(puts(calls)).toHaveLength(4);
			expect((puts(calls)[3].init!.headers as Record<string, string>)['x-base-updated-at']).toBe('U2');
			core.dispose();
		});

		it(`keeps at most ${MAX_LOST_BODIES} failed bodies, and drops the oldest`, async () => {
			const sent: string[] = [];
			let putN = 0;
			const failures = MAX_LOST_BODIES + 1;
			const { core, trip, calls } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					sent.push(call.init!.body as string);
					if (putN <= failures) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				return json({ doc: JSON.parse(sent[0]), updatedAt: 'U9' });
			});
			for (let i = 0; i < failures; i++) {
				trip.title = { en: `Edit ${i}` };
				core.retry();
				await tick();
				expect(core.status).toBe('error');
			}
			trip.title = { en: 'Final edit' };
			core.retry();
			await tick();
			// The stored doc is the first body. It was dropped from the list, so this
			// is a real difference.
			expect(puts(calls)).toHaveLength(failures + 1);
			expect(gets(calls)).toHaveLength(1);
			expect(core.status).toBe('conflict');
			core.dispose();
		});

		it('does not call onChange when disposed after the GET headers, before the body', async () => {
			let putN = 0;
			let releaseJson!: (v: unknown) => void;
			const sent: string[] = [];
			const { core, changes } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					sent.push(call.init!.body as string);
					if (putN === 1) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				return {
					ok: true,
					status: 200,
					json: () => new Promise((r) => (releaseJson = r))
				} as unknown as Response;
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick(); // PUT2 got 409; the GET headers arrived; the body waits
			expect(releaseJson).toBeTypeOf('function');
			const before = changes.length;
			core.dispose();
			releaseJson({ doc: JSON.parse(sent[0]), updatedAt: 'U2' });
			await tick(GET_TIMEOUT_MS * 2);
			expect(changes.length).toBe(before);
		});

		it('keeps one copy of a body that failed twice in a row', async () => {
			// Five failures of the same body take one slot, so an older body stays.
			const sent: string[] = [];
			let putN = 0;
			const { core, trip } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					sent.push(call.init!.body as string);
					if (putN <= MAX_LOST_BODIES + 1) throw new TypeError('network');
					if (putN === MAX_LOST_BODIES + 2) return json({ error: 'changed' }, 409);
					return json({ updatedAt: 'U9' });
				}
				return json({ doc: JSON.parse(sent[0]), updatedAt: 'U2' });
			});
			core.schedule(0);
			await tick(); // PUT1 fails: first body
			trip.title = { en: 'Same edit' };
			for (let i = 0; i < MAX_LOST_BODIES; i++) {
				core.retry();
				await tick();
			}
			trip.title = { en: 'Final edit' };
			core.retry();
			await tick();
			await tick(10);
			expect(core.status).toBe('saved');
			core.dispose();
		});

		it('aborts the 409 GET when disposed during the check', async () => {
			let putN = 0;
			let getSignal: AbortSignal | undefined;
			const { core, changes } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					if (putN === 1) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				getSignal = call.init!.signal!;
				return hang(call);
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick();
			expect(getSignal?.aborted).toBe(false);
			const before = changes.length;
			core.dispose();
			expect(getSignal?.aborted).toBe(true);
			await tick(GET_TIMEOUT_MS * 2);
			expect(changes.length).toBe(before);
		});
	});

	describe('no timers left and no calls after dispose', () => {
		// [name, handler, number of the fetch call that the dispose test holds]
		const paths: [string, (call: Call, n: number) => Promise<Response>, number][] = [
			['success', async () => json({ updatedAt: 'U1' }), 1],
			['plain 409', async () => json({ error: 'changed' }, 409), 1],
			[
				'409 with a check GET',
				async (call, n) => {
					if (isPut(call)) {
						if (n === 1) throw new TypeError('network');
						return json({ error: 'changed' }, 409);
					}
					return json({ doc: makeTrip('Other'), updatedAt: 'U9' });
				},
				3 // PUT1 fails, PUT2 gets 409, call 3 is the check GET
			],
			[
				'failure',
				async () => {
					throw new TypeError('network');
				},
				1
			],
			['server error', async () => json({ error: 'boom' }, 500), 1]
		];

		for (const [name, handler, holdAt] of paths) {
			it(`leaves no pending timer after the save resolves: ${name}`, async () => {
				const { core } = setup(handler);
				core.schedule(0);
				await tick();
				core.retry();
				await tick();
				expect(core.status).not.toBe('saving');
				expect(core.status).not.toBe('pending');
				expect(vi.getTimerCount()).toBe(0);
				core.dispose();
			});

			it(`never calls onChange after dispose: ${name}`, async () => {
				let release!: () => void;
				const gate = new Promise<void>((r) => (release = r));
				const { core, calls, changes } = setup(async (call, n) => {
					if (n === holdAt) await gate;
					return handler(call, n);
				});
				core.schedule(0);
				await tick();
				if (holdAt > 1) {
					core.retry();
					await tick();
				}
				expect(calls).toHaveLength(holdAt); // the held call has started
				const before = changes.length;
				core.dispose();
				release();
				await tick(60_000);
				expect(changes.length).toBe(before);
			});
		}
	});

	describe('httpStatus', () => {
		it('is 401 after a 401 response, and the change carries it', async () => {
			const { core, changes } = setup(async () => json({ error: 'Unauthorized' }, 401));
			core.schedule(0);
			await tick();
			expect(core.status).toBe('error');
			expect(core.httpStatus).toBe(401);
			expect(changes[changes.length - 1]).toEqual({ status: 'error', httpStatus: 401 });
			core.dispose();
		});

		it('is null after a network failure', async () => {
			const { core } = setup(async () => {
				throw new TypeError('network');
			});
			core.schedule(0);
			await tick();
			expect(core.status).toBe('error');
			expect(core.httpStatus).toBeNull();
			core.dispose();
		});

		it('is null after a success that follows a 401', async () => {
			let n = 0;
			const { core } = setup(async () => {
				n += 1;
				return n === 1 ? json({ error: 'Unauthorized' }, 401) : json({ updatedAt: 'U1' });
			});
			core.schedule(0);
			await tick();
			expect(core.httpStatus).toBe(401);
			core.retry();
			await tick();
			expect(core.status).toBe('saved');
			expect(core.httpStatus).toBeNull();
			core.dispose();
		});

		it('is null after an undo back to the saved text that follows a 401', async () => {
			let n = 0;
			const { core, trip } = setup(async () => {
				n += 1;
				return n === 1 ? json({ updatedAt: 'U1' }) : json({ error: 'Unauthorized' }, 401);
			});
			core.schedule(0);
			await tick();
			expect(core.status).toBe('saved');
			const saved = trip.title;
			trip.title = { en: 'Edit' };
			core.schedule(0);
			await tick();
			expect(core.httpStatus).toBe(401);
			trip.title = saved; // undo: the body equals the last saved body, so no PUT
			core.schedule(0);
			await tick();
			expect(core.status).toBe('saved');
			expect(core.httpStatus).toBeNull();
			expect(n).toBe(2);
			core.dispose();
		});

		it('is null when the 409 check GET fails on the network', async () => {
			let putN = 0;
			const { core } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					if (putN === 1) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				throw new TypeError('network');
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick();
			expect(core.status).toBe('error');
			expect(core.httpStatus).toBeNull();
			core.dispose();
		});

		it('is 409 on a conflict', async () => {
			const { core } = setup(async () => json({ error: 'changed' }, 409));
			core.schedule(0);
			await tick();
			expect(core.status).toBe('conflict');
			expect(core.httpStatus).toBe(409);
			core.dispose();
		});

		it('is 401 when the 409 check GET gets 401', async () => {
			let putN = 0;
			const { core } = setup(async (call) => {
				if (isPut(call)) {
					putN += 1;
					if (putN === 1) throw new TypeError('network');
					return json({ error: 'changed' }, 409);
				}
				return json({ error: 'Unauthorized' }, 401);
			});
			core.schedule(0);
			await tick();
			core.retry();
			await tick();
			expect(core.status).toBe('error');
			expect(core.httpStatus).toBe(401);
			core.dispose();
		});
	});
});
