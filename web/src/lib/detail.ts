import type { TripDetail } from './api';
import type { Mode } from './live';

/** `id` is the stop's station (what /api/stops/<id> takes); empty when the server sent none. */
export type PanelStop = { id: string; name: string; scheduled: string; expected: string | null; passed: boolean }; // "HH:MM" Europe/Zurich; expected null when equal
export type PanelModel = {
  title: string;
  kind: string;
  destination: string;
  operator: string;
  delay: string;
  stops: PanelStop[];
  note: 'estimated position';
};

export const DETAIL_REFRESH_MS = 30_000;

export const KIND: Record<Mode, string> = {
  rail: 'Train',
  tram: 'Tram',
  metro: 'Metro',
  bus: 'Bus',
  boat: 'Boat',
  funicular: 'Funicular',
  cablecar: 'Cable car',
};

/** The category is dropped when the line already starts with it and the category does not run into a word. */
export function tripTitle(category: string, line: string): string {
  if (!category) return line;
  if (line.toLowerCase().startsWith(category.toLowerCase())) {
    const next = line.charAt(category.length);
    if (next === '' || !/\p{L}/u.test(next)) return line;
  }
  return `${category} ${line}`;
}

const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** "HH:MM" in Europe/Zurich for unix seconds. */
export const hhmm = (sec: number) => clock.format(sec * 1000);

function delayText(d: TripDetail, nowSec: number, hasRealtime: boolean): string {
  if (d.cancelled) return 'Cancelled';
  if (!hasRealtime) return 'Timetable only';
  // the delay at the next stop to be reached, else at the last one
  const k = d.stops.findIndex((s, i) => d.t0 + s[1] + (d.delays?.[i]?.[1] ?? 0) > nowSec);
  const sec = d.delays?.[k < 0 ? d.stops.length - 1 : k]?.[0] ?? 0;
  const min = Math.round(sec / 60);
  return min === 0 ? 'On time' : min > 0 ? `+${min} min` : `−${-min} min`;
}

/** What the panel shows. Times are the stop's departure (arrival at the last stop). */
export function panelModel(d: TripDetail, nowSec: number, hasRealtime: boolean): PanelModel {
  const last = d.stops.length - 1;
  const stops = d.stops.map((s, i) => {
    const sched = d.t0 + (i === last ? s[0] : s[1]);
    const expected = sched + (hasRealtime ? (d.delays?.[i]?.[i === last ? 0 : 1] ?? 0) : 0);
    const scheduled = hhmm(sched);
    const shown = hhmm(expected);
    return {
      id: d.stopList?.[i]?.id ?? '',
      name: d.stopList?.[i]?.name ?? '',
      scheduled,
      expected: shown === scheduled ? null : shown,
      passed: expected <= nowSec,
    };
  });
  return {
    title: tripTitle(d.category, d.line),
    kind: KIND[d.mode as Mode] ?? 'Vehicle',
    destination: d.headsign,
    operator: d.operator,
    delay: delayText(d, nowSec, hasRealtime),
    stops,
    note: 'estimated position',
  };
}
