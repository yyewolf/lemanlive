import type { Dims } from './chain';

export type Car = { length: number; type: string; first: number; second: number; restaurant: boolean; closed: boolean; traction: boolean };
/** A train's cars on its current leg, front first; lengths in metres. */
export type Formation = { cars: Car[]; length: number; source: string; validUntil?: number /** unix seconds: the cars change at a later stop */ };

/** Asks the server for a trip's formation; null when it knows none (404). */
export type FormationFetcher = (tripId: string) => Promise<Formation | null>;

export const MAX_IN_FLIGHT = 4;
export const ASK_AGAIN_MS = 10 * 60_000;
/** After a failure (the service unreachable or out of budget, a 503) a trip is asked again after this, keeping what it had. */
export const RETRY_MS = 60_000;
const MAX_REMEMBERED = 1000;

type Entry = { nextAt: number; formation?: Formation };

/**
 * Formations per trip, asked for one at a time as the map needs them. A trip is asked at most once per
 * `ASK_AGAIN_MS`, whatever the answer (a 404 included), earlier when the answer says its cars change (`validUntil`),
 * and again after `RETRY_MS` when the request failed. At most `MAX_IN_FLIGHT` requests run at once, and a `want` over
 * that is dropped without a trace, so the caller simply asks again later.
 */
export class Formations {
  /** Called with the trip id when a request has settled with a new answer (a found or an emptied formation). */
  onchange: (tripId: string) => void = () => {};

  private entries = new Map<string, Entry>(); // oldest asked first
  private inFlight = 0;

  constructor(
    private fetcher: FormationFetcher,
    private clock: () => number,
  ) {}

  /** Requests that may start now. */
  free(): number {
    return MAX_IN_FLIGHT - this.inFlight;
  }

  /** Whether `want` would ask for this trip now, were a slot free. */
  due(tripId: string): boolean {
    const known = this.entries.get(tripId);
    return !known || this.clock() >= known.nextAt;
  }

  want(tripId: string): void {
    if (!this.due(tripId) || this.inFlight >= MAX_IN_FLIGHT) return;
    const now = this.clock();
    const known = this.entries.get(tripId);
    const entry: Entry = { nextAt: now + ASK_AGAIN_MS, formation: known?.formation };
    this.entries.delete(tripId); // re-inserted last
    this.entries.set(tripId, entry);
    if (this.entries.size > MAX_REMEMBERED) this.entries.delete(this.entries.keys().next().value!);
    this.inFlight++;
    this.fetcher(tripId).then(
      (f) => {
        this.inFlight--;
        if (this.entries.get(tripId) !== entry) return; // forgotten meanwhile
        entry.formation = f ?? undefined;
        if (f?.validUntil !== undefined) {
          // refetch when the cars change, but never in a storm: not before RETRY_MS after this answer
          entry.nextAt = Math.min(entry.nextAt, Math.max(f.validUntil * 1000, now + RETRY_MS));
        }
        this.onchange(tripId);
      },
      () => {
        this.inFlight--; // the slot is free; what the trip had stays, and it is asked again soon
        if (this.entries.get(tripId) === entry) entry.nextAt = now + RETRY_MS;
      },
    );
  }

  get(tripId: string): Formation | undefined {
    return this.entries.get(tripId)?.formation;
  }

  /** Number of trips remembered (tests). */
  size(): number {
    return this.entries.size;
  }
}

/** The drawn size of a train with this formation: its car count and mean car length, with the usual gap. */
export function dimsFrom(f: Formation, fallback: Dims): Dims {
  const n = f.cars.length;
  if (n === 0) return fallback;
  const total = f.length > 0 && Number.isFinite(f.length) ? f.length : f.cars.reduce((s, c) => s + c.length, 0);
  if (!(total > 0)) return fallback;
  return { cars: n, carLength: total / n, gap: fallback.gap };
}

const classes = (c: Car) => (c.traction ? 'locomotive or power car' : c.first > 0 && c.second > 0 ? '1st and 2nd class' : c.first > 0 ? '1st class' : c.second > 0 ? '2nd class' : 'no seats');

/** The strip of cars in words, for a screen reader. */
export function describeFormation(f: Formation): string {
  const parts = f.cars.map((c) => [classes(c), c.restaurant ? 'restaurant' : '', c.closed ? 'closed' : ''].filter(Boolean).join(', '));
  return `${f.cars.length} ${f.cars.length === 1 ? 'car' : 'cars'}, front first: ${parts.join('; ')}`;
}
