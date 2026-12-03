import type { Dims } from './chain';

export type Car = { length: number; type: string; first: number; second: number; restaurant: boolean; closed: boolean };
/** A train's cars on its current leg, front first; lengths in metres. */
export type Formation = { cars: Car[]; length: number; source: string };

/** Asks the server for a trip's formation; null when it knows none (404). */
export type FormationFetcher = (tripId: string) => Promise<Formation | null>;

export const MAX_IN_FLIGHT = 4;
export const ASK_AGAIN_MS = 10 * 60_000;
const MAX_REMEMBERED = 1000;

type Entry = { askedAt: number; formation?: Formation };

/**
 * Formations per trip, asked for one at a time as the map needs them. A trip is asked at most once per
 * `ASK_AGAIN_MS`, whatever the answer (a 404 or a failure included); at most `MAX_IN_FLIGHT` requests run at once, and
 * a `want` over that is dropped without a trace, so the caller simply asks again later.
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

  want(tripId: string): void {
    const now = this.clock();
    const known = this.entries.get(tripId);
    if (known && now - known.askedAt < ASK_AGAIN_MS) return;
    if (this.inFlight >= MAX_IN_FLIGHT) return;
    const entry: Entry = { askedAt: now, formation: known?.formation };
    this.entries.delete(tripId); // re-inserted last
    this.entries.set(tripId, entry);
    if (this.entries.size > MAX_REMEMBERED) this.entries.delete(this.entries.keys().next().value!);
    this.inFlight++;
    this.fetcher(tripId).then(
      (f) => {
        this.inFlight--;
        if (this.entries.get(tripId) !== entry) return; // forgotten meanwhile
        entry.formation = f ?? undefined;
        this.onchange(tripId);
      },
      () => {
        this.inFlight--; // the slot is free; the trip is asked again once the window is over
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

const classes = (c: Car) => (c.first > 0 && c.second > 0 ? '1st and 2nd class' : c.first > 0 ? '1st class' : c.second > 0 ? '2nd class' : 'no seats');

/** The strip of cars in words, for a screen reader. */
export function describeFormation(f: Formation): string {
  const parts = f.cars.map((c) => [classes(c), c.restaurant ? 'restaurant' : '', c.closed ? 'closed' : ''].filter(Boolean).join(', '));
  return `${f.cars.length} ${f.cars.length === 1 ? 'car' : 'cars'}, front first: ${parts.join('; ')}`;
}
