import type { TripDetail } from './api';

export type SelectionState<T = TripDetail> = {
  id: string | null;
  detail: T | null;
  /** `error`: the fetch failed and nothing is shown yet; the next refresh retries by itself. */
  phase: 'loading' | 'ready' | 'gone' | 'error';
};

export type SelectionDeps<T = TripDetail> = {
  /** The detail of `id`; null when the server no longer knows it. */
  fetch: (id: string, signal: AbortSignal) => Promise<T | null>;
  pin: (id: string | null) => void;
  onState: (s: SelectionState<T>) => void;
  refreshMs: number;
};

/** The selected trip (or stop, with a `pin` that does nothing): pins it, fetches its detail and refreshes it on a timer. */
export class Selection<T = TripDetail> {
  private id: string | null = null;
  private detail: T | null = null;
  private ctl: AbortController | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private deps: SelectionDeps<T>) {}

  select(id: string | null): void {
    if (id === this.id) return;
    this.stop();
    this.id = id;
    this.detail = null;
    this.deps.pin(id);
    if (id === null) return this.emit('loading');
    this.emit('loading');
    this.load(id);
    this.timer = setInterval(() => this.load(id), this.deps.refreshMs);
  }

  destroy(): void {
    this.stop();
    this.id = null;
    this.deps.pin(null);
  }

  private stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.ctl?.abort();
    this.ctl = undefined;
  }

  private emit(phase: SelectionState<T>['phase']): void {
    this.deps.onState({ id: this.id, detail: this.detail, phase });
  }

  private load(id: string): void {
    this.ctl?.abort();
    const ctl = (this.ctl = new AbortController());
    this.deps.fetch(id, ctl.signal).then(
      (d) => {
        if (this.ctl !== ctl || this.id !== id) return; // superseded
        if (d === null) {
          this.stop();
          this.deps.pin(null);
          this.detail = null;
          this.emit('gone');
        } else {
          this.detail = d;
          this.emit('ready');
        }
      },
      () => {
        if (this.ctl !== ctl || this.id !== id) return;
        if (!this.detail) this.emit('error'); // with a detail on screen, keep it until the next refresh
      },
    );
  }
}
