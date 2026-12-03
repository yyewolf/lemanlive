import { getWorkerCount, type Map as MapLibreMap } from 'maplibre-gl';

/**
 * `?timing` in the address shows, on the page itself, how long the basemap took to load on this device: for a phone
 * where no developer tools are at hand. Times are milliseconds since the page was opened; a tile's time runs from the
 * request to the moment it is decoded and ready to draw.
 */
export function attachTiming(map: MapLibreMap): void {
  const el = document.createElement('pre');
  el.style.cssText =
    'position:fixed;left:0;bottom:3rem;z-index:99;margin:0;padding:6px 8px;max-width:100vw;white-space:pre-wrap;font:11px/1.35 monospace;background:#000c;color:#fff;pointer-events:none';
  document.body.append(el);

  // a fixed piece of arithmetic: a few ms compiled, twenty times that where the browser's JIT is off
  const t = performance.now();
  let x = 0;
  for (let i = 0; i < 3e6; i++) x = (x * 31 + i) | 0;
  const bench = performance.now() - t + (x === 0.5 ? 1 : 0);

  const at = () => Math.round(performance.now());
  const marks: Record<string, number> = { created: at() };
  const started = new globalThis.Map<string, number>();
  const tiles: number[] = [];
  let frames = 0;
  let longest = 0;
  let last = performance.now();
  const frame = (now: number) => {
    frames++;
    longest = Math.max(longest, now - last);
    last = now;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  const key = (e: unknown) => {
    const tile = (e as { tile?: { tileID?: { key?: string | number } } }).tile;
    const source = (e as { sourceId?: string }).sourceId;
    return tile?.tileID?.key === undefined ? null : `${source}/${tile.tileID.key}`;
  };
  const paint = () => {
    const d = tiles.slice().sort((a, b) => a - b);
    const q = (p: number) => (d.length ? Math.round(d[Math.min(d.length - 1, Math.floor(d.length * p))]) : '-');
    el.textContent = [
      `style ${marks.style ?? '…'}  first tile ${marks.firstTile ?? '…'}  all tiles ${marks.tiles ?? '…'}  idle ${marks.idle ?? '…'}`,
      `tiles ${d.length} (waiting ${started.size})  each: median ${q(0.5)}  slowest ${q(1)} ms`,
      `js ${bench.toFixed(0)} ms  workers ${getWorkerCount()}  cores ${navigator.hardwareConcurrency ?? '?'}  dpr ${window.devicePixelRatio}`,
      `frames ${frames}  longest ${Math.round(longest)} ms  zoom ${map.getZoom().toFixed(1)}  pitch ${Math.round(map.getPitch())}`,
      `${(navigator as { connection?: { effectiveType?: string } }).connection?.effectiveType ?? ''}  sw ${navigator.serviceWorker?.controller ? 'yes' : 'no'}`,
    ].join('\n');
  };
  map.once('styledata', () => (marks.style = at()));
  map.on('sourcedataloading', (e: unknown) => {
    const k = key(e);
    if (k) started.set(k, performance.now());
  });
  map.on('sourcedata', (e: unknown) => {
    const k = key(e);
    const s = k === null ? undefined : started.get(k);
    if (k === null || s === undefined) return;
    started.delete(k);
    tiles.push(performance.now() - s);
    marks.firstTile ??= at();
    if (map.areTilesLoaded()) marks.tiles = at();
  });
  map.on('idle', () => (marks.idle = at()));
  // a move starts a new measurement of the tiles, so panning to a new place can be timed too
  map.on('movestart', () => {
    delete marks.tiles;
    delete marks.idle;
    longest = 0;
  });
  setInterval(paint, 250);
}
