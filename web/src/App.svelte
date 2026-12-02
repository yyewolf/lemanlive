<script lang="ts">
  import { onMount } from 'svelte';
  import { fetchStatus, fetchTrip, fetchTrips, openStream, type TripDetail } from './lib/api';
  import { Vehicles } from './lib/vehicles';
  import { Live, type Status, type Vehicle } from './lib/live';
  import { syntheticVehicle, type SyntheticSpec } from './lib/debug';
  import { createMap } from './lib/map';
  import { DETAIL_REFRESH_MS } from './lib/detail';
  import { PICK_RADIUS_COARSE, PICK_RADIUS_FINE, pickNearest, type Candidate } from './lib/pick';
  import { Selection } from './lib/selection';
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
  let detailState = $state<'loading' | 'ready' | 'gone' | 'error'>('loading');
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
    const vehicles = new Vehicles(map);
    const cands: Candidate[] = [];

    // The panel's trip is pinned so it survives view changes, and refetched every 30 s.
    const selection = new Selection({
      fetchTrip,
      pin: (id) => live.pin(id),
      onState: (s) => {
        selectedId = s.id;
        detail = s.detail;
        detailState = s.phase;
      },
      refreshMs: DETAIL_REFRESH_MS,
    });
    const serverSec = () => live.serverNowMs(Date.now()) / 1000;
    const clockTimer = setInterval(() => (nowSec = serverSec()), 5000);
    nowSec = serverSec();
    let lastTap: { id: string; x: number; y: number } | undefined;
    const select = (id: string | null) => {
      if (id === null) lastTap = undefined;
      nowSec = serverSec();
      selection.select(id);
    };
    selectRef = select;

    const coarse = window.matchMedia('(pointer: coarse)');
    map.on('click', (e) => {
      cands.length = vehicles.candidates(map, cands);
      const radius = coarse.matches ? PICK_RADIUS_COARSE : PICK_RADIUS_FINE;
      const id = pickNearest(cands, e.point.x, e.point.y, radius, lastTap);
      lastTap = id ? { id, x: e.point.x, y: e.point.y } : undefined;
      select(id);
    });

    const extra: Vehicle[] = [];
    let debugNowMs: number | null = null; // debug hook: light the scene as of this instant
    if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) {
      (window as unknown as Record<string, unknown>).__lemanlive = {
        vehicles: () => live.vehicles(Date.now()),
        status: () => status,
        forceSilence: (seconds: number) => (forcedSilence = seconds),
        zoom: () => map.getZoom(),
        level: () => vehicles.level(),
        labels: () => vehicles.labelText(),
        labelPoints: () => vehicles.labelPoints(),
        // centre the map on a vehicle at a zoom (screenshots and the zoom tests)
        // a stationary vehicle on a given path (see lib/debug.ts), to look at bends and liveries
        inject: (spec: SyntheticSpec) => {
          const v = syntheticVehicle(spec);
          const at = extra.findIndex((x) => x.id === v.id);
          if (at >= 0) extra[at] = v; // same id, new object: what Live does when a trip is re-added
          else extra.push(v);
        },
        // light the models and headlights as of an instant (ISO string), or back to the clock with null
        setTime: (iso: string | null) => (debugNowMs = iso === null ? null : Date.parse(iso)),
        camera: (o: { lon: number; lat: number; zoom: number; pitch?: number; bearing?: number }) =>
          map.jumpTo({ center: [o.lon, o.lat], zoom: o.zoom, pitch: o.pitch ?? 0, bearing: o.bearing ?? 0 }),
        jumpTo: (id: string, zoom: number) => {
          const v = live.vehicles(Date.now()).find((x) => x.id === id);
          if (v) map.jumpTo({ center: [v.lon, v.lat], zoom });
        },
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
        vehicles.setSun(debugNowMs ?? live.serverNowMs(now));
        vehicles.update(extra.length ? [...live.vehicles(now), ...extra] : live.vehicles(now), map.getZoom(), selectedId);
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
      clearInterval(clockTimer);
      selection.destroy();
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      unsubStatus();
      unsubFeeds();
      live.destroy();
      vehicles.destroy(map);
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
  {#key selectedId}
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
  {/key}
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
