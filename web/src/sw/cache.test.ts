import { describe, expect, it } from 'vitest';
import { strategies, trim, type Deps } from './cache';

const O = 'https://lemanlive.example';
const req = (path: string) => new Request(path.startsWith('http') ? path : O + path);
const ok = (body = 'x') => new Response(body, { status: 200 });

/** An in-memory Cache; keys() is in insertion order like the real one. */
class FakeCache {
  m = new Map<string, Response>();
  async match(r: Request | string) {
    return this.m.get(typeof r === 'string' ? O + r : r.url)?.clone();
  }
  async put(r: Request, res: Response) {
    this.m.set(r.url, res);
  }
  async keys() {
    return [...this.m.keys()].map((u) => new Request(u));
  }
  async delete(r: Request) {
    return this.m.delete(r.url);
  }
}
class FakeStorage {
  c = new Map<string, FakeCache>();
  async open(n: string) {
    if (!this.c.has(n)) this.c.set(n, new FakeCache());
    return this.c.get(n)!;
  }
  async keys() {
    return [...this.c.keys()];
  }
  async delete(n: string) {
    return this.c.delete(n);
  }
}
const broken = {
  open: () => Promise.reject(new Error('QuotaExceededError')),
  keys: () => Promise.reject(new Error('blocked')),
  delete: () => Promise.reject(new Error('blocked')),
};

function setup(fetchImpl: (r: Request) => Promise<Response>, storage: Deps['caches'] = new FakeStorage() as unknown as Deps['caches']) {
  const work: Promise<unknown>[] = [];
  const s = strategies({ caches: storage, fetch: fetchImpl, shell: 'll-shell-t' });
  return { s, keep: (p: Promise<unknown>) => void work.push(p), done: () => Promise.all(work), storage };
}
const net = (body = 'net') => async () => ok(body);
const down = () => Promise.reject(new TypeError('offline'));

describe('with storage that rejects, every strategy falls back to the network', () => {
  it.each(['navigate', 'shell', 'tile', 'style'] as const)('%s', async (name) => {
    const { s, keep, done } = setup(net(), broken as unknown as Deps['caches']);
    const res = await s[name](req('/x'), keep);
    expect(await res.text()).toBe('net');
    await done(); // background stores fail quietly
  });
  it('navigate with the network down and a broken store rejects like the browser would', async () => {
    const { s, keep } = setup(down, broken as unknown as Deps['caches']);
    await expect(s.navigate(req('/'), keep)).rejects.toThrow('offline');
  });
});

describe('navigate', () => {
  it('serves the precached index.html when the network is down', async () => {
    const { s, storage, keep } = setup(down);
    await (await storage.open('ll-shell-t')).put(req('/index.html'), ok('shell'));
    expect(await (await s.navigate(req('/deep'), keep)).text()).toBe('shell');
  });
  it('passes an opaque redirect through', async () => {
    const redirect = { ok: false, type: 'opaqueredirect' } as Response;
    const { s, keep } = setup(async () => redirect);
    expect(await s.navigate(req('/a'), keep)).toBe(redirect);
  });
  it('falls back to the shell on a server error', async () => {
    const { s, storage, keep } = setup(async () => new Response('bad', { status: 502 }));
    await (await storage.open('ll-shell-t')).put(req('/index.html'), ok('shell'));
    expect(await (await s.navigate(req('/'), keep)).text()).toBe('shell');
  });
});

describe('tile and style', () => {
  const tileUrl = 'https://tiles.openfreemap.org/planet/1/2/3.pbf';
  it('a tile is stored, then served with the network down', async () => {
    const a = setup(net('tile'));
    expect(await (await a.s.tile(req(tileUrl), a.keep)).text()).toBe('tile');
    await a.done();
    const b = setup(down, a.storage);
    expect(await (await b.s.tile(req(tileUrl), b.keep)).text()).toBe('tile');
  });
  it('a failed tile fetch with nothing cached rejects', async () => {
    const a = setup(down);
    await expect(a.s.tile(req(tileUrl), a.keep)).rejects.toThrow('offline');
  });
  it('a response that is not ok is not stored', async () => {
    const a = setup(async () => new Response('', { status: 404 }));
    await a.s.tile(req(tileUrl), a.keep);
    await a.done();
    expect((await a.storage.keys()).includes('ll-tiles') && (await (await a.storage.open('ll-tiles')).keys()).length).toBeFalsy();
  });
  it('style with no copy returns the network response and stores it in the background', async () => {
    const a = setup(net('style'));
    const res = await a.s.style(req('https://tiles.openfreemap.org/styles/dark'), a.keep);
    expect(await res.text()).toBe('style');
    await a.done();
    const c = await a.storage.open('ll-style');
    expect(await c.keys()).toHaveLength(1);
  });
  it('style with a copy returns it at once and refreshes it', async () => {
    const a = setup(net('new'));
    const u = 'https://tiles.openfreemap.org/styles/dark';
    await (await a.storage.open('ll-style')).put(req(u), ok('old'));
    expect(await (await a.s.style(req(u), a.keep)).text()).toBe('old');
    await a.done();
    expect(await (await (await a.storage.open('ll-style')).match(req(u)))!.text()).toBe('new');
  });
  it('style with a copy and the network down still answers', async () => {
    const a = setup(down);
    const u = 'https://tiles.openfreemap.org/styles/dark';
    await (await a.storage.open('ll-style')).put(req(u), ok('old'));
    expect(await (await a.s.style(req(u), a.keep)).text()).toBe('old');
    await a.done();
  });
});

describe('trimming', () => {
  const filled = async (n: number) => {
    const c = new FakeCache();
    for (let i = 0; i < n; i++) await c.put(req(`https://t.example/${i}.pbf`), ok());
    return c;
  };
  it('trim drops the oldest down to the floor: 3001 keys leave 2700', async () => {
    const c = await filled(3001);
    await trim(c as unknown as Cache, 3000, 2700);
    expect(c.m.size).toBe(2700);
    expect(c.m.has('https://t.example/0.pbf')).toBe(false);
    expect(c.m.has('https://t.example/300.pbf')).toBe(false);
    expect(c.m.has('https://t.example/301.pbf')).toBe(true);
    expect(c.m.has('https://t.example/3000.pbf')).toBe(true);
  });
  it('trim leaves a cache within its maximum alone', async () => {
    const c = await filled(3000);
    await trim(c as unknown as Cache, 3000, 2700);
    expect(c.m.size).toBe(3000);
  });
  it('the first store after worker start trims an oversized cache; later stores wait for every 100th', async () => {
    const a = setup(net('t'));
    const cache = await a.storage.open('ll-tiles');
    for (let i = 0; i < 3005; i++) await cache.put(req(`https://t.example/${i}.pbf`), ok());
    await a.s.store('ll-tiles', req('https://t.example/new1.pbf'), ok(), 3000, 2700);
    expect((await cache.keys()).length).toBe(2700);
    for (let i = 0; i < 400; i++) await cache.put(req(`https://t.example/f${i}.pbf`), ok());
    await a.s.store('ll-tiles', req('https://t.example/new2.pbf'), ok(), 3000, 2700); // 2nd store: no trim
    expect((await cache.keys()).length).toBe(3101);
    for (let i = 3; i <= 100; i++) await a.s.store('ll-tiles', req(`https://t.example/n${i}.pbf`), ok(), 3000, 2700);
    expect((await cache.keys()).length).toBe(2700); // the 100th store trims
  });
});
