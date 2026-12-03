import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchFormation } from './api';

const answer = (status: number, body?: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status })));
afterEach(() => vi.unstubAllGlobals());

describe('fetchFormation', () => {
  it('returns the formation with its validUntil', async () => {
    answer(200, { cars: [{ length: 26, type: 'B', first: 0, second: 80, restaurant: false, closed: false, traction: false }], length: 26, source: 's', validUntil: 99 });
    expect(await fetchFormation('a:1:b')).toMatchObject({ length: 26, validUntil: 99, cars: [{ type: 'B' }] });
  });
  it('is null on 404, and throws on 503 so the caller keeps what it had and retries soon', async () => {
    answer(404);
    expect(await fetchFormation('x')).toBeNull();
    answer(503);
    await expect(fetchFormation('x')).rejects.toThrow('HTTP 503');
  });
});
