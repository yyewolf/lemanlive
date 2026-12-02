<script lang="ts">
  import { onMount } from 'svelte';
  import { fetchStatus, fetchTrip, fetchTrips, openStream, type TripDetail } from './lib/api';
  import { Dots } from './lib/dots';
  import { Live, type Status } from './lib/live';
  import { createMap } from './lib/map';
  import { DETAIL_REFRESH_MS } from './lib/detail';
  import { MODE_RANK, PICK_RADIUS_COARSE, PICK_RADIUS_FINE, pickNearest, type Candidate } from './lib/pick';
  import StatusLine from './StatusLine.svelte';
  import TripPanel from './TripPanel.svelte';
  import type { FeedStatus } from './lib/api';

  let container: HTMLDivElement;
  let status = $state<Status>('timetable');
  let feeds = $state<FeedStatus[]>([]);
  let loadError = $state('');
  let ready = $state(false);
  let liveRef: Live | undefined;
  let selectedId = $state<string | null>(null);
  let detail = $state<TripDetail | null>(null);
  let detailState = $state<'loading' | 'ready' | 'gone'>('loading');
  let nowSec = $state(0);
  let selectRef: (id: string | null) => void = () => {};
  // Debug hook only: pretend the server has been silent this many seconds.
  let forcedSilence = $state(0);
  const lastContact = () => (forcedSilence ? Date.now() - forcedSilence * 1000 : (liveRef?.lastContactAt() ?? 0));

  onMount(() => {
    const live = new Live({ fetchTrips, openStream }, Date.now);
    const unsubStatus = live.status.subscribe((s) => (status = s));
    const unsubFeeds = live.feeds.subscribe((f) => (feeds = f));
    liveRef = live;
    fetchStatus()
      .then(
        (s) => {
          loadError = s.error;
          live.setFeeds(s.feeds);
        },
        () => {},
      )
      .finally(() => (ready = true));

    const map = createMap(container);
    const dots = new Dots(map);

    // Selection: the panel's trip is pinned so it survives view changes, and refetched every 30 s.
    let detailCtl: AbortController | undefined;
    let detailTimer: ReturnType<typeof setInterval> | undefined;
    let clockTimer: ReturnType<typeof setInterval> | undefined;
    const serverSec = () => live.serverNowMs(Date.now()) / 1000;
    const loadDetail = (id: string) => {
      detailCtl?.abort();
      const ctl = (detailCtl = new AbortController());
      fetchTrip(id, ctl.signal).then(
        (d) => {
          if (ctl.signal.aborted) return;
          if (d === null) {
            detailState = 'gone';
            live.pin(null);
          } else {
            detail = d;
            detailState = 'ready';
          }
        },
        () => {}, // keep what is shown; the next refresh retries
      );
    };
    const select = (id: string | null) => {
      clearInterval(detailTimer);
      clearInterval(clockTimer);
      detailCtl?.abort();
      selectedId = id;
      detail = null;
      live.pin(id);
      if (id === null) return;
      detailState = 'loading';
      nowSec = serverSec();
      loadDetail(id);
      detailTimer = setInterval(() => loadDetail(id), DETAIL_REFRESH_MS);
      clockTimer = setInterval(() => (nowSec = serverSec()), 5000);
    };
    selectRef = select;

    const coarse = window.matchMedia('(pointer: coarse)');
    let lastTap: { id: string; x: number; y: number } | undefined;
    map.on('click', (e) => {
      const cands: Candidate[] = live.vehicles(Date.now()).map((v) => {
        const p = map.project([v.lon, v.lat]);
        return { id: v.id, x: p.x, y: p.y, rank: MODE_RANK[v.mode] };
      });
      const radius = coarse.matches ? PICK_RADIUS_COARSE : PICK_RADIUS_FINE;
      const id = pickNearest(cands, e.point.x, e.point.y, radius, lastTap);
      lastTap = id ? { id, x: e.point.x, y: e.point.y } : undefined;
      select(id);
    });

    if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) {
      (window as unknown as Record<string, unknown>).__lemanlive = {
        vehicles: () => live.vehicles(Date.now()),
        status: () => status,
        forceSilence: (seconds: number) => (forcedSilence = seconds),
        zoom: () => map.getZoom(),
        screenPoint: (id: string) => {
          const v = live.vehicles(Date.now()).find((x) => x.id === id);
          const p = v && map.project([v.lon, v.lat]);
          return p ? { x: p.x, y: p.y } : null;
        },
      };
    }

    const sendView = () => {
      const b = map.getBounds();
      live.setView(
        { minLon: b.getWest(), minLat: b.getSouth(), maxLon: b.getEast(), maxLat: b.getNorth() },
        map.getZoom(),
      );
    };
    map.on('moveend', sendView);
    sendView();

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let raf = 0;
    let lastDraw = -Infinity;
    const tick = () => {
      const now = Date.now();
      if (!reduced.matches || now - lastDraw >= 1000) {
        lastDraw = now;
        dots.update(live.vehicles(now), selectedId);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    const onVisible = () => {
      if (document.visibilityState === 'visible') live.wake();
    };
    document.addEventListener('visibilitychange', onVisible);
    const onOnline = () => live.wake();
    window.addEventListener('online', onOnline);

    return () => {
      selectRef = () => {};
      select(null);
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      unsubStatus();
      unsubFeeds();
      live.destroy();
      dots.destroy(map);
      map.remove();
    };
  });
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape' && selectedId !== null) {
      selectRef(null);
      container.focus();
    }
  }}
/>

<div class="map" bind:this={container} tabindex="-1" role="region" aria-label="Map of running public transport vehicles"></div>
{#if selectedId !== null}
  <TripPanel
    {detail}
    state={detailState}
    {nowSec}
    live={status === 'live'}
    onclose={() => {
      selectRef(null);
      container.focus();
    }}
  />
{/if}
<StatusLine status={forcedSilence ? 'reconnecting' : status} {ready} {feeds} {lastContact} error={loadError} />

<style>
  .map {
    position: fixed;
    inset: 0;
  }
  .map:focus {
    outline: none;
  }
</style>
