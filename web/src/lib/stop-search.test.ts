import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stop } from './api';
import { SEARCH_DELAY_MS, SEARCH_MIN_CHARS, StopSearch, modesText, searchNote, type SearchState } from './stop-search';

const stop = (id: string, name: string, modes: string[] = ['bus']): Stop => ({ id, name, lon: 6, lat: 46, modes });

type Call = { q: string; signal: AbortSignal; resolve: (s: Stop[]) => void; reject: (e: unknown) => void };

function setup() {
  const calls: Call[] = [];
  const states: SearchState[] = [];
  const s = new StopSearch({
    search: (q, signal) => new Promise<Stop[]>((resolve, reject) => calls.push({ q, signal, resolve, reject })),
    onState: (st) => states.push(st),
  });
  const last = () => states[states.length - 1];
  return { s, calls, states, last };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('StopSearch', () => {
  it('asks once the typing pauses, with the trimmed text', async () => {
    const { s, calls, last } = setup();
    s.input('g');
    s.input('ge');
    s.input(' gen ');
    expect(calls).toHaveLength(0);
    expect(last()).toMatchObject({ query: ' gen ', phase: 'loading', results: [] });
    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    expect(calls).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(calls.map((c) => c.q)).toEqual(['gen']);
    calls[0].resolve([stop('1', 'Genève', ['rail']), stop('2', 'Genthod')]);
    await flush();
    expect(last()).toMatchObject({ phase: 'ready', active: 0 });
    expect(last().results.map((r) => r.name)).toEqual(['Genève', 'Genthod']);
  });

  it('does not ask for less than the minimum, and forgets what it had', async () => {
    const { s, calls, last } = setup();
    s.input('ge');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    calls[0].resolve([stop('1', 'Genève')]);
    await flush();
    s.input('g'.repeat(SEARCH_MIN_CHARS - 1));
    expect(last()).toMatchObject({ phase: 'idle', results: [], active: -1 });
    expect(calls[0].signal.aborted).toBe(true);
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 2);
    expect(calls).toHaveLength(1);
    s.input('   ');
    expect(last().phase).toBe('idle');
  });

  it('aborts the request a newer text replaces, and drops its late answer', async () => {
    const { s, calls, last } = setup();
    s.input('lau');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    s.input('laus');
    expect(calls[0].signal.aborted).toBe(true);
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    calls[1].resolve([stop('1', 'Lausanne')]);
    await flush();
    calls[0].resolve([stop('9', 'Laufen')]); // a server that ignored the abort
    await flush();
    expect(last().results.map((r) => r.name)).toEqual(['Lausanne']);
  });

  it('keeps the list on screen while the next one loads', async () => {
    const { s, calls, last } = setup();
    s.input('lau');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    calls[0].resolve([stop('1', 'Lausanne'), stop('2', 'Laufen')]);
    await flush();
    s.move(1);
    s.input('laus');
    expect(last()).toMatchObject({ phase: 'loading', active: 0 });
    expect(last().results).toHaveLength(2);
  });

  it('says so when nothing matches and when the request fails; the same text can be asked again', async () => {
    const { s, calls, last } = setup();
    s.input('xyzzy');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    calls[0].resolve([]);
    await flush();
    expect(last()).toMatchObject({ phase: 'ready', results: [], active: -1 });

    s.input('bern');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    calls[1].reject(new Error('offline'));
    await flush();
    expect(last()).toMatchObject({ phase: 'error', results: [] });
    s.retry();
    expect(calls).toHaveLength(3); // at once: the user asked
    calls[2].resolve([stop('1', 'Bern')]);
    await flush();
    expect(last()).toMatchObject({ phase: 'ready', active: 0 });
  });

  it('an aborted request is not an error', async () => {
    const { s, calls, last } = setup();
    s.input('bern');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    s.input('');
    calls[0].reject(new DOMException('aborted', 'AbortError'));
    await flush();
    expect(last().phase).toBe('idle');
  });

  it('moves the active result with the arrows, around the ends', async () => {
    const { s, calls, last } = setup();
    s.move(1); // nothing to move in
    s.input('ge');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    calls[0].resolve([stop('1', 'A'), stop('2', 'B'), stop('3', 'C')]);
    await flush();
    expect(s.current()?.name).toBe('A');
    s.move(1);
    expect(last().active).toBe(1);
    s.move(1);
    s.move(1);
    expect(last().active).toBe(0);
    s.move(-1);
    expect(s.current()?.name).toBe('C');
    s.setActive(1);
    expect(s.current()?.name).toBe('B');
    s.setActive(7);
    expect(s.current()?.name).toBe('B');
  });

  it('reset empties it and stops what was under way', () => {
    const { s, calls, last } = setup();
    s.input('bern');
    s.reset();
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 2);
    expect(calls).toHaveLength(0);
    expect(last()).toEqual({ query: '', phase: 'idle', results: [], active: -1 });
  });
});

describe('modesText', () => {
  it('names the modes a rider knows', () => {
    expect(modesText(['rail', 'tram', 'bus'])).toBe('Train · Tram · Bus');
    expect(modesText(['cablecar'])).toBe('Cable car');
    expect(modesText([])).toBe('');
    expect(modesText(['hovercraft'])).toBe('');
  });
});

describe('searchNote', () => {
  const st = (o: Partial<SearchState>): SearchState => ({ query: 'bern', phase: 'ready', results: [], active: -1, ...o });
  it('tells each state apart', () => {
    expect(searchNote(st({ query: '', phase: 'idle' }))).toMatch(/Type/);
    expect(searchNote(st({ phase: 'loading' }))).toBe('Searching…');
    expect(searchNote(st({ phase: 'loading', results: [stop('1', 'Bern')] }))).toBe(''); // the old list still stands
    expect(searchNote(st({ query: ' bern ' }))).toBe('No stop matches “bern”.');
    expect(searchNote(st({ phase: 'error' }))).toMatch(/could not/i);
    expect(searchNote(st({ results: [stop('1', 'Bern')] }))).toBe('');
  });
});
