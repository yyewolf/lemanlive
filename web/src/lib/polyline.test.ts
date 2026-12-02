import { describe, expect, it } from 'vitest';
import { decodePolyline, makeSampler } from './polyline';

describe('decodePolyline', () => {
  it('decodes the reference string as [lon, lat]', () => {
    const want = [[-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252]];
    const got = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(got).toHaveLength(3);
    got.forEach((p, i) => {
      expect(Math.abs(p[0] - want[i][0])).toBeLessThan(1e-5);
      expect(Math.abs(p[1] - want[i][1])).toBeLessThan(1e-5);
    });
  });
});

describe('makeSampler', () => {
  const a: [number, number] = [6.0, 46.0];
  const b: [number, number] = [6.0, 46.1];
  const total = 0.1 * (Math.PI / 180) * 6371008.8;

  it('returns the first point, midpoint and last point, clamping beyond the ends', () => {
    const at = makeSampler([a, b]);
    expect(at(0)).toMatchObject({ lon: 6.0, lat: 46.0 });
    const mid = at(total / 2);
    expect(mid.lon).toBeCloseTo(6.0, 9);
    expect(mid.lat).toBeCloseTo(46.05, 6);
    expect(at(total)).toMatchObject({ lon: 6.0, lat: 46.1 });
    expect(at(-50).lat).toBe(46.0);
    expect(at(total * 3).lat).toBe(46.1);
  });

  it('reports a bearing, north is 0 and east is 90', () => {
    expect(makeSampler([a, b])(10).bearing).toBeCloseTo(0, 3);
    expect(makeSampler([[6, 46], [6.1, 46]])(10).bearing).toBeCloseTo(90, 1);
  });

  it('handles degenerate paths', () => {
    expect(makeSampler([a])(5)).toMatchObject({ lon: 6.0, lat: 46.0 });
    expect(makeSampler([a, a])(5)).toMatchObject({ lon: 6.0, lat: 46.0 });
  });
});
