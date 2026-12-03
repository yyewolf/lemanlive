import type { Stop } from './api';
import { KIND } from './detail';
import type { Mode } from './live';

/** How long the typing must pause before the server is asked. */
export const SEARCH_DELAY_MS = 150;
/** One letter matches thousands of stops and says nothing of what is wanted. */
export const SEARCH_MIN_CHARS = 2;

export type SearchState = {
  /** The field's text as typed. */
  query: string;
  /** `idle`: too little typed to ask. `loading` keeps the results of the text before, so the list does not blink. */
  phase: 'idle' | 'loading' | 'ready' | 'error';
  results: Stop[];
  /** The result the arrow keys are on, -1 with no results. */
  active: number;
};

export type SearchDeps = {
  search: (q: string, signal: AbortSignal) => Promise<Stop[]>;
  onState: (s: SearchState) => void;
};

/** The stop search box's state: asks as the typing pauses, one request at a time, and tracks the result the keys are on. */
export class StopSearch {
  private state: SearchState = { query: '', phase: 'idle', results: [], active: -1 };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ctl: AbortController | undefined;

  constructor(private deps: SearchDeps) {}

  /** The field's text changed. */
  input(query: string): void {
    this.stop();
    if (query.trim().length < SEARCH_MIN_CHARS) return this.set({ query, phase: 'idle', results: [], active: -1 });
    // the old list stays until the new one comes, but the keys go back to its top: it is about to change
    this.set({ ...this.state, query, phase: 'loading', active: this.state.results.length ? 0 : -1 });
    this.timer = setTimeout(() => this.ask(), SEARCH_DELAY_MS);
  }

  /** Asks again for the text as it stands, at once (after an error). */
  retry(): void {
    this.stop();
    if (this.state.query.trim().length < SEARCH_MIN_CHARS) return;
    this.set({ ...this.state, phase: 'loading' });
    this.ask();
  }

  /** Moves the active result by `by`, from the last to the first and back. */
  move(by: number): void {
    const n = this.state.results.length;
    if (n === 0) return;
    this.set({ ...this.state, active: (((this.state.active + by) % n) + n) % n });
  }

  setActive(i: number): void {
    if (i < 0 || i >= this.state.results.length || i === this.state.active) return;
    this.set({ ...this.state, active: i });
  }

  /** The result the keys are on. */
  current(): Stop | null {
    return this.state.results[this.state.active] ?? null;
  }

  /** Back to an empty field; whatever was under way is dropped. */
  reset(): void {
    this.stop();
    this.set({ query: '', phase: 'idle', results: [], active: -1 });
  }

  destroy(): void {
    this.stop();
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.ctl?.abort();
    this.ctl = undefined;
  }

  private set(s: SearchState): void {
    this.state = s;
    this.deps.onState(s);
  }

  private ask(): void {
    const ctl = (this.ctl = new AbortController());
    this.deps.search(this.state.query.trim(), ctl.signal).then(
      (results) => {
        if (this.ctl !== ctl) return; // a newer text took over
        this.set({ ...this.state, phase: 'ready', results, active: results.length ? 0 : -1 });
      },
      () => {
        if (this.ctl !== ctl) return;
        this.set({ ...this.state, phase: 'error', results: [], active: -1 });
      },
    );
  }
}

/** A stop's modes as a rider names them: "Train · Tram · Bus". */
export function modesText(modes: readonly string[]): string {
  return modes
    .map((m) => KIND[m as Mode] ?? '')
    .filter(Boolean)
    .join(' · ');
}

/** The line under the field when there is no list to show, empty otherwise. */
export function searchNote(s: SearchState): string {
  switch (s.phase) {
    case 'idle':
      return 'Type the name of a stop or station.';
    case 'error':
      return 'The search could not be reached. Press Enter to try again.';
    case 'loading':
      return s.results.length ? '' : 'Searching…';
    case 'ready':
      return s.results.length ? '' : `No stop matches “${s.query.trim()}”.`;
  }
}
