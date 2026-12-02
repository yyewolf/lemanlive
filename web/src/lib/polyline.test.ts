import { describe, expect, it } from 'vitest';
import { decodePolyline } from './polyline';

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
