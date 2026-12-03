import type { components } from './api-types';
import type { Formation } from './formation';

type Schemas = components['schemas'];

// The generated trip arrays are loose (`number[] | null`); the server always
// sends fixed-size tuples, so narrow them here.
// `path` is inline (SSE events, single-trip detail) or absent in a list, where `pathRef` indexes the response's `paths`.
export type TripDTO = Omit<Schemas['TripDTO'], 'stops' | 'delays'> & {
  /** per stop: arr, dep (s after t0, scheduled), dist (whole metres, rounded by the server: at most 0.5 m off) */
  stops: [number, number, number][];
  /** per stop: arr, dep delay (s) */
  delays?: [number, number][];
};
/** `paths` holds each distinct encoded polyline once; a trip without an inline `path` uses `paths[pathRef]`. */
export type TripsResponse = { now: number; trips: TripDTO[]; paths?: string[] };
export type TripDetail = Omit<Schemas['TripDetail'], 'stops' | 'delays'> & {
  /** per stop: arr, dep (s after t0, scheduled), dist (m) */
  stops: [number, number, number][];
  /** per stop: arr, dep delay (s) */
  delays?: [number, number][];
};
export type StatusResponse = Schemas['StatusResponse'];
export type FeedStatus = Schemas['FeedStatus'];

export type DelayEvent = { id: string; delays: [number, number][] };
export type CancelEvent = Schemas['CancelEvent'];
export type TripEvent = { trip: TripDTO };
export type StatusEvent = Schemas['StatusEvent'];
export type ClockEvent = Schemas['ClockEvent'];

export type Box = { minLon: number; minLat: number; maxLon: number; maxLat: number };

export type StreamHandlers = {
  delay?: (e: DelayEvent) => void;
  cancel?: (e: CancelEvent) => void;
  trip?: (e: TripEvent) => void;
  status?: (e: StatusEvent) => void;
  clock?: (e: ClockEvent) => void;
  open?: () => void;
  /** `closed` is true when the browser has given up (readyState CLOSED) and will not retry. */
  error?: (closed: boolean) => void;
};

const boxParam = (b: Box) => `${b.minLon},${b.minLat},${b.maxLon},${b.maxLat}`;

function query(box: Box, zoom: number): string {
  return new URLSearchParams({ bbox: boxParam(box), zoom: String(zoom) }).toString();
}

async function getJSON<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

export async function fetchTrips(box: Box, zoom: number, signal?: AbortSignal): Promise<TripsResponse> {
  const res = await getJSON<{ now: number; trips: TripDTO[] | null; paths: string[] | null }>(
    `/api/trips?${query(box, zoom)}`,
    signal,
  );
  return { now: res.now, trips: res.trips ?? [], paths: res.paths ?? [] };
}

/** One trip's detail; null when the server no longer knows it (404). */
export async function fetchTrip(id: string, signal?: AbortSignal): Promise<TripDetail | null> {
  const res = await fetch(`/api/trips/${encodeURIComponent(id)}`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`trip ${id}: HTTP ${res.status}`);
  return (await res.json()) as TripDetail;
}

/** A trip's cars on its current leg; null when the server knows none (404: not a Swiss train, no key, or no data). */
export async function fetchFormation(id: string, signal?: AbortSignal): Promise<Formation | null> {
  const res = await fetch(`/api/trips/${encodeURIComponent(id)}/formation`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`formation ${id}: HTTP ${res.status}`);
  const f = (await res.json()) as Schemas['FormationDTO'];
  return { cars: f.cars ?? [], length: f.length, source: f.source, validUntil: f.validUntil };
}

export function fetchStatus(): Promise<StatusResponse> {
  return getJSON<StatusResponse>('/api/status');
}

/** Opens the event stream and returns a function that closes it. */
export function openStream(box: Box, zoom: number, handlers: StreamHandlers): () => void {
  const es = new EventSource(`/api/stream?${query(box, zoom)}`);
  const on = <T>(name: string, fn: ((e: T) => void) | undefined) => {
    if (fn) es.addEventListener(name, (ev) => fn(JSON.parse((ev as MessageEvent<string>).data) as T));
  };
  on('delay', handlers.delay);
  on('cancel', handlers.cancel);
  on('trip', handlers.trip);
  on('status', handlers.status);
  on('clock', handlers.clock);
  if (handlers.open) es.onopen = handlers.open;
  if (handlers.error) es.onerror = () => handlers.error!(es.readyState === EventSource.CLOSED);
  return () => es.close();
}
