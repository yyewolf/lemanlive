import { describe, expect, it } from 'vitest';
import type { TripDetail } from './api';
import { panelModel, tripTitle } from './detail';

const T0 = 1795993200; // 2026-12-02 00:00 +01:00
const detail = {
  id: 'ch:20261202:x',
  line: 'S10',
  category: 'S',
  mode: 'rail',
  operator: 'CFF',
  headsign: 'Lausanne',
  path: '',
  t0: T0,
  positionNote: 'estimated position',
  stops: [
    [8 * 3600, 8 * 3600, 0],
    [8 * 3600 + 600, 8 * 3600 + 600, 5000],
    [8 * 3600 + 1200, 8 * 3600 + 1200, 9000],
  ],
  delays: [
    [0, 0],
    [120, 120],
    [120, 120],
  ],
  stopList: [{ name: 'A' }, { name: 'B' }, { name: 'C' }],
} as unknown as TripDetail;

describe('panelModel', () => {
  it('words delay and next stops', () => {
    const m = panelModel(detail, T0 + 8 * 3600 + 5 * 60, true);
    expect(m.delay).toBe('+2 min');
    expect(m.title).toBe('S10');
    expect(m.kind).toBe('Train');
    expect(m.stops.filter((s) => !s.passed).map((s) => [s.name, s.scheduled, s.expected])).toEqual([
      ['B', '08:10', '08:12'],
      ['C', '08:20', '08:22'],
    ]);
    expect(m.stops[0]).toMatchObject({ scheduled: '08:00', expected: null, passed: true });
    expect(m.note).toBe('estimated position');
    expect(panelModel(detail, T0 + 8 * 3600, false).delay).toBe('Timetable only');
  });

  it('the first stop not passed is the next one, or the current one while the train dwells', () => {
    const long = {
      ...detail,
      stops: [[28800, 28800, 0], [29400, 29400, 5000], [30000, 30120, 9000], [30600, 30600, 12000], [31200, 31200, 15000]],
      delays: undefined,
      stopList: ['A', 'B', 'C', 'D', 'E'].map((name) => ({ name })),
    } as unknown as TripDetail;
    const firstShown = (now: number) => {
      const m = panelModel(long, T0 + now, false);
      return { passed: m.stops.filter((x) => x.passed).map((x) => x.name), first: m.stops.find((x) => !x.passed)?.name };
    };
    expect(firstShown(29700)).toEqual({ passed: ['A', 'B'], first: 'C' }); // between B and C: next is C
    expect(firstShown(30060)).toEqual({ passed: ['A', 'B'], first: 'C' }); // dwelling at C (arrived 30000, leaves 30120)
    expect(firstShown(30120)).toEqual({ passed: ['A', 'B', 'C'], first: 'D' }); // has left C
    expect(firstShown(31200)).toEqual({ passed: ['A', 'B', 'C', 'D', 'E'], first: undefined }); // the last stop counts at its arrival
  });

  it('says on time, early, cancelled, and uses the line alone when it equals the category', () => {
    const early = { ...detail, delays: [[-60, -60], [-120, -120], [-120, -120]] } as TripDetail;
    expect(panelModel(early, T0 + 8 * 3600 + 300, true).delay).toBe('−2 min');
    const none = { ...detail, delays: undefined } as TripDetail;
    expect(panelModel(none, T0 + 8 * 3600 + 300, true).delay).toBe('On time');
    expect(panelModel({ ...detail, cancelled: true }, T0, true).delay).toBe('Cancelled');
  });

  it('shows no expected times when there is no real-time data', () => {
    const m = panelModel(detail, T0 + 8 * 3600 + 300, false);
    expect(m.stops.every((s) => s.expected === null)).toBe(true);
  });

  it('compares minutes, not seconds, for the struck time', () => {
    const small = { ...detail, delays: [[0, 0], [20, 20], [20, 20]] } as TripDetail;
    expect(panelModel(small, T0, true).stops.every((s) => s.expected === null)).toBe(true);
  });
});

describe('tripTitle', () => {
  it.each([
    ['S', 'S10', 'S10'],
    ['IC', 'IC 5', 'IC 5'],
    ['RE', 'RE 33', 'RE 33'],
    ['B', '12', 'B 12'],
    ['T', '14', 'T 14'],
    ['S', 'Sprinter', 'S Sprinter'],
  ])('%s + %s', (category, line, title) => {
    expect(tripTitle(category, line)).toBe(title);
  });
});
