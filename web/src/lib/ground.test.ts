import { afterEach, describe, expect, it, vi } from 'vitest';
import { groundBase, groundChanged, groundEpoch, groundFrame, groundZ } from './ground';

const flat = { getTerrain: () => null, queryTerrainElevation: () => 999, getCameraTargetElevation: () => 999 };
const relief = (height: (lon: number, lat: number) => number | null, base = 375) => ({
  getTerrain: () => ({ source: 'dem' }),
  queryTerrainElevation: (p: unknown) => height((p as number[])[0], (p as number[])[1]),
  getCameraTargetElevation: () => base,
});

afterEach(() => groundFrame(flat as never));

describe('ground', () => {
  it('is at 0 on a flat map, whatever the map would answer', () => {
    groundFrame(flat as never);
    expect(groundZ(6.1, 46.2)).toBe(0);
    expect(groundBase()).toBe(0);
  });

  it('with relief, is the map\'s elevation at the point and the camera target\'s for the view', () => {
    groundFrame(relief((lon, lat) => 1000 * (lon - 6) + lat) as never);
    expect(groundZ(6.5, 46)).toBeCloseTo(546, 9);
    expect(groundZ(6.25, 40)).toBeCloseTo(290, 9);
    expect(groundBase()).toBe(375);
  });

  it('is 0 where no elevation has loaded yet', () => {
    groundFrame(relief(() => null) as never);
    expect(groundZ(6.1, 46.2)).toBe(0);
  });

  it('does not allocate a point per question', () => {
    const seen: unknown[] = [];
    const m = relief(() => 1);
    m.queryTerrainElevation = vi.fn((p: unknown) => (seen.push(p), 1));
    groundFrame(m as never);
    groundZ(6, 46);
    groundZ(7, 47);
    expect(seen[0]).toBe(seen[1]);
  });

  it('its epoch changes when relief is switched and when told the heights changed, and not otherwise', () => {
    groundFrame(flat as never);
    const e0 = groundEpoch();
    groundFrame(flat as never);
    expect(groundEpoch()).toBe(e0);
    const m = relief(() => 1);
    groundFrame(m as never);
    const e1 = groundEpoch();
    expect(e1).not.toBe(e0);
    groundFrame(m as never);
    expect(groundEpoch()).toBe(e1);
    groundChanged();
    expect(groundEpoch()).not.toBe(e1);
  });
});
