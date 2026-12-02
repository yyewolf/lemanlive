import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TripDetail } from './api';
import { Selection, type SelectionState } from './selection';

const detail = (id: string) => ({ id }) as unknown as TripDetail;

type Call = { id: string; signal: AbortSignal; resolve: (d: TripDetail | null) => void; reject: (e: unknown) => void };

let calls: Call[];
let states: SelectionState[];
let pins: (string | null)[];
let sel: Selection;

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  states = [];
  pins = [];
  sel = new Selection({
    fetchTrip: (id, signal) => new Promise((resolve, reject) => calls.push({ id, signal, resolve, reject })),
    pin: (id) => pins.push(id),
    onState: (s) => states.push(s),
    refreshMs: 30_000,
  });
});
afterEach(() => {
  sel.destroy();
  vi.useRealTimers();
});
const last = () => states[states.length - 1];

describe('Selection', () => {
  it('pins, loads and shows the detail', async () => {
    sel.select('a');
    expect(pins).toEqual(['a']);
    expect(last()).toEqual({ id: 'a', detail: null, phase: 'loading' });
    calls[0].resolve(detail('a'));
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toEqual({ id: 'a', detail: detail('a'), phase: 'ready' });
  });

  it('aborts the first fetch and ignores its late response when a second trip is selected', async () => {
    sel.select('a');
    sel.select('b');
    expect(calls[0].signal.aborted).toBe(true);
    calls[1].resolve(detail('b'));
    calls[0].resolve(detail('a')); // arrives late, ignores the abort
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toEqual({ id: 'b', detail: detail('b'), phase: 'ready' });
  });

  it('selecting the same trip again does nothing', () => {
    sel.select('a');
    sel.select('a');
    expect(calls).toHaveLength(1);
  });

  it('on 404 says gone, unpins and stops refreshing', async () => {
    sel.select('a');
    calls[0].resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(last().phase).toBe('gone');
    expect(pins[pins.length - 1]).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });

  it('refetches every refresh period', async () => {
    sel.select('a');
    calls[0].resolve(detail('a'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(2);
    calls[1].resolve({ ...detail('a'), headsign: 'x' } as TripDetail);
    await vi.advanceTimersByTimeAsync(0);
    expect(last().detail).toMatchObject({ headsign: 'x' });
  });

  it('stops everything when closed, and when destroyed', async () => {
    sel.select('a');
    sel.select(null);
    expect(calls[0].signal.aborted).toBe(true);
    expect(pins[pins.length - 1]).toBeNull();
    expect(last().id).toBeNull();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls).toHaveLength(1);

    sel.select('b');
    sel.destroy();
    expect(calls[1].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls).toHaveLength(2);
  });

  it('a failed first fetch ends in an error state and the next tick retries', async () => {
    sel.select('a');
    calls[0].reject(new Error('network'));
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toEqual({ id: 'a', detail: null, phase: 'error' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(2);
    calls[1].resolve(detail('a'));
    await vi.advanceTimersByTimeAsync(0);
    expect(last().phase).toBe('ready');
  });

  it('a failed refresh keeps the detail on screen', async () => {
    sel.select('a');
    calls[0].resolve(detail('a'));
    await vi.advanceTimersByTimeAsync(30_000);
    calls[1].reject(new Error('network'));
    await vi.advanceTimersByTimeAsync(0);
    expect(last().phase).toBe('ready');
  });
});
