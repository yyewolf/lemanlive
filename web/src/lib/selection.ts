import type { TripDetail } from './api';

export type SelectionState = {
  id: string | null;
  detail: TripDetail | null;
  /** `error`: the fetch failed and nothing is shown yet; the next refresh retries by itself. */
  phase: 'loading' | 'ready' | 'gone' | 'error';
};

export type SelectionDeps = {
  fetchTrip: (id: string, signal: AbortSignal) => Promise<TripDetail | null>;
  pin: (id: string | null) => void;
  onState: (s: SelectionState) => void;
  refreshMs: number;
};

/** The selected trip: pins it, fetches its detail and refreshes it on a timer. */
export class Selection {
  private id: string | null = null;
  private detail: TripDetail | null = null;
  private ctl: AbortController | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private deps: SelectionDeps) {}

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

  private emit(phase: SelectionState['phase']): void {
    this.deps.onState({ id: this.id, detail: this.detail, phase });
  }

  private load(id: string): void {
    this.ctl?.abort();
    const ctl = (this.ctl = new AbortController());
    this.deps.fetchTrip(id, ctl.signal).then(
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
