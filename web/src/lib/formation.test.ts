import { beforeEach, describe, expect, it } from 'vitest';
import type { Dims } from './chain';
import { describeFormation, dimsFrom, Formations, MAX_IN_FLIGHT, ASK_AGAIN_MS, RETRY_MS, type Formation } from './formation';

const car = (length: number, over: Partial<Formation['cars'][number]> = {}) => ({
  length,
  type: 'B',
  first: 0,
  second: 80,
  restaurant: false,
  closed: false,
  traction: false,
  ...over,
});
const eight = (): Formation => ({
  cars: [car(26.8), car(26.8), car(26.8), car(26.8), car(26.8), car(26.8), car(26.8), car(18.5)].map((c, i) => (i === 7 ? { ...c, second: 0 } : c)),
  length: 201.4,
  source: 'SBB formation data',
});
const fallback: Dims = { cars: 4, carLength: 18.5, gap: 1 };

type Call = { id: string; resolve: (f: Formation | null) => void; reject: (e: unknown) => void };
let calls: Call[];
let now: number;
let changed: string[];
let f: Formations;

beforeEach(() => {
  calls = [];
  now = 1_000_000;
  changed = [];
  f = new Formations(
    (id) => new Promise((resolve, reject) => calls.push({ id, resolve, reject })),
    () => now,
  );
  f.onchange = (id) => changed.push(id);
});
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('Formations', () => {
  it('fetches a wanted trip once and keeps the answer', async () => {
    f.want('a');
    f.want('a'); // already in flight
    expect(calls.map((c) => c.id)).toEqual(['a']);
    expect(f.get('a')).toBeUndefined();
    calls[0].resolve(eight());
    await settle();
    expect(f.get('a')?.cars).toHaveLength(8);
    expect(changed).toEqual(['a']);
    f.want('a');
    expect(calls).toHaveLength(1);
  });

  it('holds at most four requests in flight and does not remember a trip it could not ask', async () => {
    for (const id of ['a', 'b', 'c', 'd', 'e']) f.want(id);
    expect(calls.map((c) => c.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(MAX_IN_FLIGHT).toBe(4);
    calls[0].resolve(eight());
    await settle();
    f.want('e'); // a slot is free: asked now, not refused for 10 minutes
    expect(calls.map((c) => c.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('does not ask again within 10 minutes, then does', async () => {
    f.want('a');
    calls[0].resolve(eight());
    await settle();
    now += ASK_AGAIN_MS - 1;
    f.want('a');
    expect(calls).toHaveLength(1);
    now += 2;
    f.want('a');
    expect(calls).toHaveLength(2);
    expect(f.get('a')).toBeDefined(); // the old answer stays until the new one arrives
  });

  it('remembers a 404 for the same window', async () => {
    f.want('bus');
    calls[0].resolve(null);
    await settle();
    expect(f.get('bus')).toBeUndefined();
    expect(changed).toEqual(['bus']);
    now += 60_000;
    f.want('bus');
    expect(calls).toHaveLength(1);
    now += ASK_AGAIN_MS;
    f.want('bus');
    expect(calls).toHaveLength(2);
  });

  it('forgets a formation when the retry finds nothing', async () => {
    f.want('a');
    calls[0].resolve(eight());
    await settle();
    now += ASK_AGAIN_MS + 1;
    f.want('a');
    calls[1].resolve(null);
    await settle();
    expect(f.get('a')).toBeUndefined();
  });

  it('frees the slot of a rejected fetch and retries it after a minute, not ten', async () => {
    for (const id of ['a', 'b', 'c', 'd']) f.want(id);
    calls[0].reject(new Error('network'));
    await settle();
    f.want('e');
    expect(calls.map((c) => c.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    f.want('a'); // inside the minute
    expect(calls).toHaveLength(5);
    now += RETRY_MS + 1;
    calls[1].resolve(null); // a slot is free
    await settle();
    f.want('a');
    expect(calls.map((c) => c.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'a']);
    expect(changed).not.toContain('a'); // a failure is not a change
  });

  it('keeps what a trip had when the refetch fails (a 503), and asks again after a minute', async () => {
    f.want('a');
    calls[0].resolve(eight());
    await settle();
    now += ASK_AGAIN_MS + 1;
    f.want('a');
    calls[1].reject(new Error('HTTP 503'));
    await settle();
    expect(f.get('a')?.cars).toHaveLength(8);
    now += RETRY_MS - 1;
    f.want('a');
    expect(calls).toHaveLength(2);
    now += 2;
    f.want('a');
    expect(calls).toHaveLength(3);
  });

  it('asks again once validUntil has passed, inside the 10 minutes', async () => {
    f.want('a');
    calls[0].resolve({ ...eight(), validUntil: (now + 5 * 60_000) / 1000 });
    await settle();
    now += 5 * 60_000 - 1;
    f.want('a');
    expect(calls).toHaveLength(1);
    expect(f.due('a')).toBe(false);
    now += 2;
    expect(f.due('a')).toBe(true);
    f.want('a');
    expect(calls).toHaveLength(2);
    expect(f.get('a')).toBeDefined(); // the old answer stays until the new one arrives
  });

  it('never refetches in a storm: a validUntil already past waits a minute', async () => {
    f.want('a');
    calls[0].resolve({ ...eight(), validUntil: (now - 3600_000) / 1000 });
    await settle();
    f.want('a');
    expect(calls).toHaveLength(1);
    now += RETRY_MS + 1;
    f.want('a');
    expect(calls).toHaveLength(2);
  });

  it('a validUntil beyond the window does not postpone the refetch', async () => {
    f.want('a');
    calls[0].resolve({ ...eight(), validUntil: (now + 3600_000) / 1000 });
    await settle();
    now += ASK_AGAIN_MS + 1;
    expect(f.due('a')).toBe(true);
  });

  it('reports free slots', () => {
    expect(f.free()).toBe(MAX_IN_FLIGHT);
    f.want('a');
    expect(f.free()).toBe(MAX_IN_FLIGHT - 1);
  });

  it('keeps its memory bounded', async () => {
    for (let i = 0; i < 1200; i++) {
      f.want(`t${i}`);
      calls[calls.length - 1].resolve(null);
      await settle();
    }
    expect(f.size()).toBeLessThanOrEqual(1000);
    f.want('t1199'); // the newest is still remembered
    expect(calls).toHaveLength(1200);
  });
});

describe('dimsFrom', () => {
  it('takes the number of cars and their mean length, keeping the gap', () => {
    expect(dimsFrom(eight(), fallback)).toEqual({ cars: 8, carLength: 201.4 / 8, gap: 1 });
    expect(dimsFrom(eight(), fallback).carLength).toBeCloseTo(25.175, 6);
  });
  it('falls back without cars or with nonsense lengths', () => {
    expect(dimsFrom({ cars: [], length: 0, source: '' }, fallback)).toBe(fallback);
    expect(dimsFrom({ cars: [car(0)], length: 0, source: '' }, fallback)).toBe(fallback);
    expect(dimsFrom({ cars: [car(20)], length: NaN, source: '' }, fallback)).toEqual({ cars: 1, carLength: 20, gap: 1 });
  });
});

describe('describeFormation', () => {
  it('reads the cars front to back with class and restaurant', () => {
    const t = describeFormation({
      cars: [car(26.8, { first: 0, second: 59 }), car(26.8, { first: 40, second: 0, restaurant: true }), car(18.5, { second: 0, closed: true, traction: true })],
      length: 72.1,
      source: '',
    });
    expect(t).toBe('3 cars, front first: 2nd class; 1st class, restaurant; locomotive or power car, closed');
  });
  it('says 1 car in the singular', () => {
    expect(describeFormation({ cars: [car(20)], length: 20, source: '' })).toBe('1 car, front first: 2nd class');
  });
});
