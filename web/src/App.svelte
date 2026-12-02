<script lang="ts">
  import { onMount } from 'svelte';
  import { fetchStatus, fetchTrips, openStream } from './lib/api';
  import { Dots } from './lib/dots';
  import { Live, type Status } from './lib/live';
  import { createMap } from './lib/map';
  import StatusLine from './StatusLine.svelte';
  import type { FeedStatus } from './lib/api';

  let container: HTMLDivElement;
  let status = $state<Status>('timetable');
  let feeds = $state<FeedStatus[]>([]);
  let loadError = $state('');
  let ready = $state(false);
  let liveRef: Live | undefined;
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

    if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) {
      (window as unknown as Record<string, unknown>).__lemanlive = {
        vehicles: () => live.vehicles(Date.now()),
        status: () => status,
        forceSilence: (seconds: number) => (forcedSilence = seconds),
        zoom: () => map.getZoom(),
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
        dots.update(live.vehicles(now));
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

<div class="map" bind:this={container} role="region" aria-label="Map of running public transport vehicles"></div>
<StatusLine status={forcedSilence ? 'reconnecting' : status} {ready} {feeds} {lastContact} error={loadError} />

<style>
  .map {
    position: fixed;
    inset: 0;
  }
</style>
