<script lang="ts">
  import { mount, onMount, unmount } from 'svelte';
  import { fetchFormation, fetchStatus, fetchStop, fetchStops, fetchTrip, fetchTrips, openStream, type Stop, type StopBoard, type TripDetail } from './lib/api';
  import { Formations, type Formation } from './lib/formation';
  import { Vehicles } from './lib/vehicles';
  import { StopLayers } from './lib/stoplayer';
  import { StopsView } from './lib/stops';
  import { Live, type Status, type Vehicle } from './lib/live';
  import { basemapState, moveSynthetic, syntheticVehicle, type SyntheticSpec } from './lib/debug';
  import { applyBasemap, loadBasemap, saveBasemap, type Basemap } from './lib/basemap';
  import { groundZ } from './lib/ground';
  import { applyRelief, loadRelief, saveRelief, SHADE } from './lib/terrain';
  import { createMap } from './lib/map';
  import { DETAIL_REFRESH_MS, tripTitle } from './lib/detail';
  import { PICK_RADIUS_COARSE, PICK_RADIUS_FINE, pickNearest, type Candidate } from './lib/pick';
  import { Selection, type SelectionState } from './lib/selection';
  import { CameraEases, DOUBLE_TAP_MS, DoubleTap, Follow, PendingFollow, endsFollow, findVehicle, followOffset, viewSender } from './lib/follow';
  import { formatHash, parseHash, type Scene } from './lib/hash';
  import StatusLine from './StatusLine.svelte';
  import TripPanel from './TripPanel.svelte';
  import StopPanel from './StopPanel.svelte';
  import SearchBox from './SearchBox.svelte';
  import MapToggle from './MapToggle.svelte';
  import JourneyPanel from './JourneyPanel.svelte';
  import { JourneyLayer } from './lib/journey-layer';
  import { Route, type RouteState } from './lib/journey-route';
  import { UserPosition } from './lib/user-position';
  import { PositionLayer } from './lib/user-position-layer';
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
  // A stop is selected in place of a trip, never with one: selecting either clears the other.
  let stopId = $state<string | null>(null);
  let board = $state<StopBoard | null>(null);
  let boardState = $state<'loading' | 'ready' | 'gone' | 'error'>('loading');
  // The board's own clock: the server's time in the answer plus the time since it came. A board can arrive before the
  // server clock offset is known, and what has "already left" must not be judged by this device's clock.
  let boardAtMs = $state(0);
  let wallMs = $state(0);
  const boardNow = $derived(board ? board.now + Math.max(0, wallMs - boardAtMs) / 1000 : 0);
  let formation = $state<Formation | null>(null); // the selected train's real cars
  let creditFormations = $state(false); // a formation has been shown: credit its source
  let nowSec = $state(0);
  let followed = $state(false);
  let focusOnOpen = $state(true);
  let panelEl = $state<HTMLElement>();
  let toggleFollowRef: () => void = () => {};
  let selectRef: (id: string | null) => void = () => {};
  let selectStopRef: (id: string | null) => void = () => {};
  let openStopRef: (id: string) => void = () => {};
  let findStopRef: (stop: Stop) => void = () => {};
  let openTripRef: (id: string) => void = () => {};
  let writeHashRef: () => void = () => {};
  // Journey planning (see lib/journey-route.ts): the open route, if any, and its controller. A "Route here" button
  // calls routeRef.open({ id, name }); that asks for the user's position, so only call it from the user's action.
  let route = $state<RouteState | null>(null);
  // what the tab and a shared link are called: the thing that is open
  const pageTitle = $derived.by(() => {
    const open =
      selectedId !== null
        ? detail && `${tripTitle(detail.category, detail.line)} to ${detail.headsign}`
        : stopId !== null
          ? board?.name
          : route && `Route to ${route.destination.name}`;
    return open ? `${open} · LemanLive` : 'LemanLive';
  });
  let routeRef: Route | undefined;
  // the trips the shown journey rides: while a route is open every other vehicle is drawn faint, so the route reads
  let routeTrips: Set<string> | null = null;
  const routeDim = (zoom: number) => (zoom < 9 ? 0.1 : 0.25); // far out the faint dots still add up to a blob
  let journeyEl = $state<HTMLElement>();
  let showTripRef: (id: string) => void = () => {};
  // Debug hook only: pretend the server has been silent this many seconds.
  let forcedSilence = $state(0);
  let offline = $state(!navigator.onLine); // the browser knows before the stream's silence shows it
  const lastContact = () => (forcedSilence ? Date.now() - forcedSilence * 1000 : (liveRef?.lastContactAt() ?? 0));

  // The open panel's box, for follow's offset: read when the panel appears, resizes, ends its entrance animation, or the
  // window resizes, never per frame.
  const panelBox = {
    rect: null as DOMRect | null,
    stop: () => {},
  };
  $effect(() => {
    const el = panelEl;
    panelBox.stop();
    if (!el || (selectedId === null && stopId === null)) {
      panelBox.rect = null;
      return;
    }
    const read = () => (panelBox.rect = el.getBoundingClientRect());
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    el.addEventListener('animationend', read);
    window.addEventListener('resize', read);
    panelBox.stop = () => {
      ro.disconnect();
      el.removeEventListener('animationend', read);
      window.removeEventListener('resize', read);
      panelBox.stop = () => {};
    };
    return () => panelBox.stop();
  });

  // selection and follow changes reach the URL straight away (map moves are throttled in onMount)
  $effect(() => {
    void selectedId;
    void stopId;
    void followed;
    void route; // an open route is in the URL too
    writeHashRef();
  });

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

    // A link's view is where the map starts, before any vehicles are asked for.
    const linked = parseHash(location.hash);
    const map = createMap(container, linked.view ?? undefined);
    if (new URLSearchParams(location.search).has('timing')) void import('./lib/timing').then((m) => m.attachTiming(map));
    const vehicles = new Vehicles(map);
    // The stops: quiet markers and names under the vehicles, asked for as the view moves (they do not change otherwise).
    const stopLayers = new StopLayers(map);
    const stopsView = new StopsView({ fetchStops }, () => stopLayers.setStops(stopsView.stops));

    // The Aerial and Relief toggles sit in the map's top right under the zoom buttons; both choices are remembered.
    // applyBasemap and applyRelief wait for the style.
    let basemap: Basemap = loadBasemap();
    let relief = loadRelief() === 'relief';
    const aerialProps = $state({
      label: 'Aerial',
      pressed: basemap === 'aerial',
      onchange: (on: boolean) => {
        basemap = on ? 'aerial' : 'dark';
        aerialProps.pressed = on;
        saveBasemap(basemap);
        applyBasemap(map, basemap);
        applyRelief(map, relief, basemap);
        vehicles.setOverImagery(on);
      },
    });
    const reliefProps = $state({
      label: 'Relief',
      pressed: relief,
      onchange: (on: boolean) => {
        relief = reliefProps.pressed = on;
        saveRelief(on ? 'relief' : 'flat');
        applyRelief(map, relief, basemap);
      },
    });
    let toggleApps: ReturnType<typeof mount>[] = [];
    map.addControl(
      {
        onAdd: () => {
          const el = document.createElement('div');
          el.className = 'maplibregl-ctrl maplibregl-ctrl-group basemap-ctrl';
          toggleApps = [mount(MapToggle, { target: el, props: aerialProps }), mount(MapToggle, { target: el, props: reliefProps })];
          return el;
        },
        onRemove: () => {
          for (const a of toggleApps) void unmount(a);
          toggleApps = [];
        },
      },
      'top-right',
    );
    applyBasemap(map, basemap);
    applyRelief(map, relief, basemap);
    vehicles.setOverImagery(basemap === 'aerial');
    const cands: Candidate[] = [];

    // Real train formations: asked for the selected train and for the trains drawn as models in view; a trip's answer
    // replaces its default size (Live reads it when it adds the trip and on each answer, never per frame).
    const formations = new Formations(fetchFormation, () => live.serverNowMs(Date.now()));
    live.useFormations((id) => formations.get(id));
    formations.onchange = (id) => {
      live.refreshDims(id);
      const f = formations.get(id);
      if (f) creditFormations = true;
      if (id === selectedId) formation = f ?? null;
    };
    // scratch for the pass below, reused so a tick allocates no objects
    const nearIds: string[] = [];
    const nearD: number[] = [];
    const askFormations = () => {
      if (selectedId !== null && detail?.mode === 'rail') formations.want(selectedId);
      if (vehicles.level() !== 'models' || formations.free() === 0) return;
      const b = map.getBounds();
      const c = map.getCenter();
      const w = b.getWest(), e = b.getEast(), s = b.getSouth(), n = b.getNorth();
      nearIds.length = nearD.length = 0;
      const frame = live.lastVehicles();
      for (let i = 0; i < frame.length; i++) {
        const v = frame[i];
        if (v.mode !== 'rail' || v.lon < w || v.lon > e || v.lat < s || v.lat > n || !formations.due(v.id)) continue;
        nearIds.push(v.id);
        nearD.push(Math.hypot(v.lon - c.lng, v.lat - c.lat));
      }
      // the middle of the screen first, when more trains are due than requests may run
      for (let k = formations.free(); k > 0 && nearIds.length > 0; k--) {
        let best = 0;
        for (let i = 1; i < nearD.length; i++) if (nearD[i] < nearD[best]) best = i;
        formations.want(nearIds[best]);
        nearIds.splice(best, 1);
        nearD.splice(best, 1);
      }
    };
    const formationTimer = setInterval(askFormations, 500); // twice a second, not per frame

    // The panel's trip is pinned so it survives view changes, and refetched every 30 s.
    const selection = new Selection({
      fetch: fetchTrip,
      pin: (id) => live.pin(id),
      onState: (s) => {
        selectedId = s.id;
        formation = (s.id !== null ? formations.get(s.id) : undefined) ?? null;
        detail = s.detail;
        detailState = s.phase;
        if (s.phase === 'ready') {
          nowSec = serverSec();
          askFormations(); // a rail trip's formation, without waiting for the next tick
        } // the panel's next stop follows the server's clock, not a stale reading
        if (s.id !== null && s.id === restoring) onRestored(s);
      },
      refreshMs: DETAIL_REFRESH_MS,
    });
    const serverSec = () => live.serverNowMs(Date.now()) / 1000;
    const clockTimer = setInterval(() => {
      nowSec = serverSec();
      wallMs = Date.now();
    }, 1000); // also catches the server clock offset arriving after the panel opened
    nowSec = serverSec();
    let lastTap: { id: string; x: number; y: number } | undefined;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const follow = new Follow(() => reduced.matches);
    // A trip taken from the URL (first load, back/forward, an edited hash), and whether to follow it once it is drawn.
    let restoring: string | null = null;
    const pending = new PendingFollow();
    const onRestored = (s: SelectionState) => {
      if (s.phase === 'gone') {
        restoring = null;
        // an old link: the panel says the trip is gone, and nothing is followed
        pending.cancel();
        followed = false;
        writeHashRef();
      } else if (s.phase === 'ready' && s.detail) {
        restoring = null;
        if (!live.has(s.id!)) live.addPinned(s.detail); // not in the view the server sent
      }
    };
    // The stop panel's board, refetched like a trip's detail. Nothing is pinned: a stop is not a vehicle.
    let restoringStop: string | null = null; // a stop taken from the URL
    let showStop: string | null = null; // a stop opened from a list: the map goes to it once its place is known
    const stopSelection = new Selection<StopBoard>({
      fetch: fetchStop,
      pin: () => {},
      onState: (s) => {
        stopId = s.id;
        if (s.phase === 'ready') boardAtMs = wallMs = Date.now(); // each ready state is a fresh answer
        board = s.detail;
        boardState = s.phase;
        // the ring is drawn at once when the stop is on the map, else when its board says where it is
        stopLayers.setSelected(s.id === null ? null : (s.detail ?? stopLayers.find(s.id) ?? null));
        if (s.id !== null && s.id === restoringStop && (s.phase === 'gone' || s.phase === 'ready')) {
          restoringStop = null; // an old link: the panel says the stop is gone
        }
        if (s.id !== null && s.id === showStop && s.detail) {
          showStop = null;
          // getBounds() of a tilted view reaches far past what is seen, and the panel covers part of the rest
          const p = map.project([s.detail.lon, s.detail.lat]);
          const box = panelBox.rect;
          const w = container.clientWidth;
          const h = container.clientHeight;
          const sheet = box !== null && box.left <= 0 && box.right >= w;
          const right = box !== null && !sheet ? box.left : w;
          const bottom = sheet ? box!.top : h;
          const m = 48;
          if (p.x < m || p.y < m || p.x > right - m || p.y > bottom - m) {
            const off = followOffset({ w, h }, box);
            map.easeTo({ center: [s.detail.lon, s.detail.lat], offset: [off.x, off.y], duration: reduced.matches ? 0 : 600, animate: !reduced.matches });
          }
        }
      },
      refreshMs: DETAIL_REFRESH_MS,
    });
    const selectStop = (id: string | null) => {
      if (id !== null) select(null);
      if (id !== restoringStop) restoringStop = null;
      if (id !== showStop) showStop = null;
      focusOnOpen = true;
      nowSec = serverSec();
      stopSelection.select(id);
    };
    const select = (id: string | null) => {
      if (id !== null) selectStop(null);
      if (id !== restoring) restoring = null;
      if (id !== selectedId) pending.cancel();
      focusOnOpen = true;
      if (id === null) lastTap = undefined;
      if (id !== follow.following()) follow.stop();
      followed = follow.following() !== null;
      nowSec = serverSec();
      selection.select(id);
    };
    selectRef = select;
    selectStopRef = selectStop;
    // from the trip panel's stop list: the stop may be off screen
    openStopRef = (id) => {
      showStop = id;
      selectStop(id);
    };
    // from the search: the stop may be anywhere in the country, so the map goes to it, close enough to show the streets around
    findStopRef = (s) => {
      map.easeTo({ center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), 14), duration: reduced.matches ? 0 : 800, animate: !reduced.matches });
      selectStop(s.id);
    };
    // from a stop's departures: the trip may not be among those the view holds (it has not left yet, or runs elsewhere)
    openTripRef = (id) => {
      restoring = id;
      select(id);
    };
    toggleFollowRef = () => {
      const waiting = pending.cancel();
      if (follow.following()) follow.stop();
      else if (!waiting && selectedId !== null) {
        if (findVehicle(live.vehicles(frozenMs ?? Date.now()), selectedId)) follow.start(selectedId);
        // not on the map yet (it has not left): the follow starts when it is, however long that takes
        else pending.arm(selectedId, Infinity);
      }
      followed = follow.following() !== null || pending.armed();
      writeHashRef();
    };
    // Only the user's own gestures carry an originalEvent; our jumpTo/easeTo calls and the zoom buttons do not.
    // Moving the map away ends follow; rotating, tilting and zooming go on around the followed vehicle.
    for (const type of ['dragstart', 'zoomstart', 'rotatestart', 'pitchstart', 'movestart', 'wheel'] as const) {
      map.on(type, (e) => {
        const ev = (e as { originalEvent?: unknown }).originalEvent;
        if (!ev) return;
        if (pending.cancel()) {
          writeHashRef(); // a follow that has not started is off once the user takes the map
          followed = false;
        }
        if (!follow.following() || !endsFollow(type, ev)) return;
        follow.userGesture();
        followed = false;
      });
    }

    // A key, a button or a double click animates the camera: follow waits for it (our move would cut it short).
    const eases = new CameraEases();
    let easedAway = false; // follow left the camera alone and has to ease back
    for (const axis of ['zoom', 'rotate', 'pitch'] as const) {
      map.on(`${axis}start`, (e) => eases.started(axis, (e as { originalEvent?: unknown }).originalEvent));
      map.on(`${axis}end`, () => eases.ended(axis));
    }

    const coarse = window.matchMedia('(pointer: coarse)');
    const pickRadius = () => (coarse.matches ? PICK_RADIUS_COARSE : PICK_RADIUS_FINE);
    // A double click or double tap on a vehicle follows it. The first press selects it as any click does; the second
    // starts the follow, and MapLibre's own answer to it (zooming in) is held back.
    const doubleTap = new DoubleTap();
    let followedByTap = -Infinity; // when a second press last started a follow (performance.now())
    map.on('click', (e) => {
      // "Choose on the map" is waiting: this click is the route's start, and nothing else
      if (routeRef?.takeClick({ lat: e.lngLat.lat, lon: e.lngLat.wrap().lng })) return;
      const now = performance.now();
      // a click is the user acting, even on the trip already selected: a link's pending follow is off
      if (pending.cancel()) {
        writeHashRef();
        followed = follow.following() !== null;
      }
      const twice = doubleTap.take(e.point.x, e.point.y, now, pickRadius());
      if (twice !== null && twice === selectedId) {
        if (follow.following() !== twice) follow.start(twice);
        followed = true;
        followedByTap = now;
        return;
      }
      cands.length = vehicles.candidates(map, cands);
      const id = pickNearest(cands, e.point.x, e.point.y, pickRadius(), lastTap);
      lastTap = id ? { id, x: e.point.x, y: e.point.y } : undefined;
      doubleTap.picked(id, e.point.x, e.point.y, now);
      select(id);
      // a vehicle wins over a stop under it; with no vehicle there, the stop under the pointer (or nothing)
      selectStop(id === null ? stopLayers.pick(e.point.x, e.point.y, pickRadius()) : null);
    });
    // the mouse: the browser's dblclick comes after the second click
    map.on('dblclick', (e) => {
      if (performance.now() - followedByTap <= DOUBLE_TAP_MS) e.preventDefault();
    });
    // a finger: MapLibre zooms on the second touch itself and no click would come, so that touch is taken from it
    map.on('touchstart', (e) => {
      if (e.points.length === 1 && doubleTap.pending(e.point.x, e.point.y, performance.now(), pickRadius()) !== null) e.preventDefault();
    });

    const extra: Vehicle[] = [];
    const extraSpecs: { spec: SyntheticSpec; t0: number }[] = []; // debug hook: what each injected vehicle was made from
    const extraPose = { lon: 0, lat: 0, bearing: 0 };
    const withExtra: Vehicle[] = []; // the frame's vehicles plus the injected ones, reused
    const frames: number[] = []; // debug hook: rAF timestamps of the last 2 s
    const stamp = (t: number) => {
      frames.push(t);
      while (frames.length && frames[0] < t - 2000) frames.shift();
      debugRaf = requestAnimationFrame(stamp);
    };
    let debugRaf = 0;
    let debugNowMs: number | null = null; // debug hook: light the scene as of this instant
    let frozenMs: number | null = null; // debug hook: the vehicles' clock, stopped
    let debugSelected: string | null = null; // debug hook: selected for the layers only
    // Dev server, or a build made with VITE_DEBUG=1 (the e2e build); a production build leaves the hook out entirely.
    if (import.meta.env.DEV || import.meta.env.VITE_DEBUG === '1') {
      debugRaf = requestAnimationFrame(stamp);
      (window as unknown as Record<string, unknown>).__lemanlive = {
        // frames per second over the last 2 s of animation frames
        fps: () => (frames.length < 2 ? 0 : ((frames.length - 1) * 1000) / (frames[frames.length - 1] - frames[0])),
        frameTimes: () => frames.slice(),
        setZoom: (z: number) => map.setZoom(z),
        // resolves once the map has stopped moving with its tiles loaded and two more frames are drawn (e2e waits)
        settled: () =>
          new Promise<void>((resolve) => {
            const frames = () => requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            map.once('idle', frames); // after the next render with no move or tile load pending
            map.triggerRepaint();
          }),
        moving: () => map.isMoving(),
        drawn: () => vehicles.drawn(),
        drawnPoint: (id: string) => vehicles.drawnPoint(id),
        ring: () => vehicles.ring(),
        // mark a vehicle selected for the layers only (an injected one has no trip to open); null to stop
        markSelected: (id: string | null) => (debugSelected = id),
        project: (lon: number, lat: number) => {
          const p = map.project([lon, lat]);
          return { x: p.x, y: p.y };
        },
        cands: () => { const c: Candidate[] = []; c.length = vehicles.candidates(map, c); return c.map((x) => ({ ...x })); },
        // the vehicles of the last drawn frame (a copy: asking never advances Live or touches its objects)
        vehicles: () => vehicles.drawnVehicles(),
        // stop the vehicles' clock where it is (true), or let it run again (false): click targets then hold still
        freeze: (on: boolean) => (frozenMs = on ? (frozenMs ?? Date.now()) : null),
        status: () => status,
        forceSilence: (seconds: number) => (forcedSilence = seconds),
        zoom: () => map.getZoom(),
        // the basemap and whether each imagery layer is shown
        basemap: () => basemapState(map, basemap),
        level: () => vehicles.level(),
        // whether the map has relief and its slopes are shaded, and the height of the ground at a point (0 on a flat map)
        relief: () => ({ on: !!map.getTerrain(), shaded: !!map.getLayer(SHADE) }),
        groundAt: (lon: number, lat: number) => groundZ(lon, lat),
        // the stop markers drawn last, and whether each one's name is
        stops: () => stopLayers.drawn(),
        labels: () => vehicles.labelText(),
        labelPoints: () => vehicles.labelPoints(),
        // the label boxes drawn in the last frame, in screen pixels
        labelBoxes: () => vehicles.labelBoxes(),
        // centre the map on a vehicle at a zoom (screenshots and the zoom tests)
        // a vehicle on a given path (see lib/debug.ts), standing still or moving at `speed`, to look at bends and liveries
        inject: (spec: SyntheticSpec) => {
          const v = syntheticVehicle(spec);
          const at = extra.findIndex((x) => x.id === v.id);
          const made = { spec, t0: Date.now() };
          if (at >= 0) {
            extra[at] = v; // same id, new object: what Live does when a trip is re-added
            extraSpecs[at] = made;
          } else {
            extra.push(v);
            extraSpecs.push(made);
          }
        },
        // light the models and headlights as of an instant (ISO string), or back to the clock with null
        setTime: (iso: string | null) => (debugNowMs = iso === null ? null : Date.parse(iso)),
        camera: (o: { lon: number; lat: number; zoom: number; pitch?: number; bearing?: number }) =>
          map.jumpTo({ center: [o.lon, o.lat], zoom: o.zoom, pitch: o.pitch ?? 0, bearing: o.bearing ?? 0 }),
        jumpTo: (id: string, zoom: number) => {
          const v = vehicles.drawnVehicles().find((x) => x.id === id);
          if (v) map.jumpTo({ center: [v.lon, v.lat], zoom });
        },
        screenPoint: (id: string) => {
          // where the last frame drew it (the middle car as models), on screen
          const d = vehicles.drawnPoint(id);
          const p = d && map.project([d.lon, d.lat]);
          return p ? { x: p.x, y: p.y } : null;
        },
      };
    }

    // Journey planning: the route's lines and "you are here" marker on the map; JourneyPanel (below) lists the legs.
    // The user's position: one object for the dot on the map, the locate button beside the zoom buttons and a route's start.
    const position = new UserPosition();
    const positionLayer = new PositionLayer(map, position, {
      reducedMotion: () => reduced.matches,
      acted: () => selectedId !== null || stopId !== null || route !== null,
      // the middle of the map the open panel leaves free, as for a followed vehicle
      offset: () => {
        const j = journeyEl?.getBoundingClientRect();
        return followOffset({ w: container.clientWidth, h: container.clientHeight }, panelBox.rect ?? (j?.width ? j : null));
      },
      // going to the position takes the camera from a followed vehicle
      ongo: () => {
        follow.stop();
        pending.cancel();
        followed = false;
      },
    });
    // A route in a link is restored without asking the browser for the position, and its stop's name is fetched.
    const router = new Route(new JourneyLayer(map), (s) => (route = s), {
      reducedMotion: () => reduced.matches,
      position,
      nameOf: (id) => fetchStop(id).then((b) => b?.name ?? null),
    });
    routeRef = router;
    // a ride picked in the journey panel opens like a linked trip: it may not be in the view the server sent
    showTripRef = (id) => {
      restoring = id;
      select(id);
    };
    const hook = (window as unknown as { __lemanlive?: Record<string, unknown> }).__lemanlive;
    if (hook) {
      // debug hook: plan and draw a route to a stop from a given position (without one, from the browser's position)
      hook.route = (to: string, from?: { lat: number; lon: number }, name?: string) => router.open({ id: to, name: name ?? to }, from);
      hook.journey = () => router.drawn();
      hook.position = () => positionLayer.drawn();
    }

    // the map centre for the sun, refreshed whenever the view is sent (no allocation per frame)
    const centre = { lng: 0, lat: 0 };
    const sendViewNow = () => {
      const c = map.getCenter();
      centre.lng = c.lng;
      centre.lat = c.lat;
      const b = map.getBounds();
      const box = { minLon: b.getWest(), minLat: b.getSouth(), maxLon: b.getEast(), maxLat: b.getNorth() };
      live.setView(box, map.getZoom());
      stopsView.setView(box, map.getZoom());
    };
    // Following moves the camera every frame: send the view at most once a second then.
    const views = viewSender(sendViewNow, () => follow.following() !== null);
    map.on('moveend', () => views.moved());
    views.moved();

    // The URL hash mirrors the view, the selected trip and follow. replaceState neither adds history entries nor
    // fires hashchange, so writing never loops back into a restore; map moves (every frame while following) are
    // written at most every 500 ms.
    let easing = false;
    let easeEnd: { done: () => void; timer: ReturnType<typeof setTimeout> } | null = null; // the eased move under way
    const cancelEaseEnd = () => {
      if (!easeEnd) return;
      map.off('moveend', easeEnd.done);
      clearTimeout(easeEnd.timer);
      easeEnd = null;
    };
    const scene = (): Scene => {
      const c = map.getCenter().wrap();
      return {
        // while an eased move from an edited hash is under way the hash already holds where it ends
        view: easing
          ? parseHash(location.hash).view
          : { zoom: map.getZoom(), lat: c.lat, lon: c.lng, bearing: map.getBearing(), pitch: map.getPitch() },
        trip: selectedId,
        stop: stopId,
        follow: follow.following() !== null || pending.armed(),
        route: router.link(),
      };
    };
    const writeHash = () => {
      const sc = scene();
      const h = formatHash(sc);
      if (h === location.hash) return;
      // Opening a trip, a stop or a route is a step the browser's Back button undoes; map moves, follow and closing
      // rewrite the step they happen in.
      const was = parseHash(location.hash);
      const key = (s: Scene) => `${s.trip ?? ''}|${s.stop ?? ''}|${s.route?.to ?? ''}`;
      const opened = key(sc) !== key(was) && key(sc) !== '||';
      history[opened ? 'pushState' : 'replaceState'](history.state, '', location.pathname + location.search + h);
    };
    writeHashRef = writeHash;
    const hashes = viewSender(writeHash, () => true, 500);
    map.on('moveend', () => hashes.moved());

    // Takes a scene read from the URL; the trip goes through the same path as a click, including "no longer exists".
    const applyScene = (sc: Scene, view: boolean) => {
      const want = sc.follow && sc.trip !== null;
      if (!want || follow.following() !== sc.trip) {
        follow.stop();
        followed = false;
      }
      if (view && sc.view) {
        cancelEaseEnd(); // a second edit during an ease: the first one's end must not write its view
        easing = false;
        if (!reduced.matches) {
          easing = true;
          const done = () => {
            cancelEaseEnd();
            if (!easing) return;
            easing = false;
            writeHash();
          };
          easeEnd = { done, timer: setTimeout(done, 1000) }; // the timer: in case the move was a no-op and ends without an event
          map.once('moveend', done);
        }
        map.easeTo({
          center: [sc.view.lon, sc.view.lat],
          zoom: sc.view.zoom,
          bearing: sc.view.bearing,
          pitch: sc.view.pitch,
          duration: reduced.matches ? 0 : 800,
          animate: !reduced.matches,
        });
      }
      if (sc.trip === null) select(null);
      else if (sc.trip !== selectedId) {
        restoring = sc.trip;
        select(sc.trip);
      }
      if (sc.stop === null) selectStop(null);
      else if (sc.stop !== stopId) {
        restoringStop = sc.stop;
        selectStop(sc.stop);
      }
      if (sc.route) router.restore(sc.route.to, sc.route.from);
      else router.close();
      if (want && follow.following() !== sc.trip) pending.arm(sc.trip!, Date.now());
      else pending.cancel();
      writeHash();
    };
    const onHashChange = () => applyScene(parseHash(location.hash), true);
    window.addEventListener('hashchange', onHashChange);
    applyScene(linked, false); // the map already stands at the linked view
    // a plain open goes to where the user is; a link is opened as it was made (see PositionLayer.boot)
    positionLayer.boot(linked.view === null && linked.trip === null && linked.stop === null && !linked.route);
    if (linked.trip !== null || linked.stop !== null || linked.route) focusOnOpen = false; // the user did not act: leave keyboard focus where the browser put it

    let raf = 0;
    let lastDraw = -Infinity;
    // How long frames take, smoothed: on a slow device (a phone, a browser with its JIT off) updating the vehicles
    // every frame fills the main thread, and the basemap, which needs it to show each tile it has loaded, crawls. The
    // vehicles then give way: much while tiles are loading, a little when frames are very long anyway.
    let lastFrame = 0;
    let frameMs = 16;
    const vehiclePeriod = (loading: boolean) => (loading ? (frameMs > 24 ? Math.min(600, frameMs * 4) : 0) : frameMs > 50 ? Math.min(250, frameMs * 1.5) : 0);
    const tick = () => {
      const wall = Date.now();
      const now = frozenMs ?? wall;
      if (lastFrame) frameMs += 0.3 * (Math.min(1000, wall - lastFrame) - frameMs);
      lastFrame = wall;
      // a followed vehicle carries the camera: it is never held back
      const due = frozenMs !== null || follow.following() !== null || wall - lastDraw >= vehiclePeriod(!map.areTilesLoaded());
      if (due && (!reduced.matches || wall - lastDraw >= 1000)) {
        lastDraw = wall;
        vehicles.setSun(debugNowMs ?? live.serverNowMs(now), centre.lng, centre.lat);
        // Live reuses the array it returns; Vehicles.update copies what it keeps
        let all = live.vehicles(now);
        if (extra.length) {
          for (let i = 0; i < extra.length; i++) moveSynthetic(extra[i], extraSpecs[i].spec, (now - extraSpecs[i].t0) / 1000, extraPose);
          withExtra.length = 0;
          for (let i = 0; i < all.length; i++) withExtra.push(all[i]);
          for (let i = 0; i < extra.length; i++) withExtra.push(extra[i]);
          all = withExtra;
        }
        // Live sets each alpha anew every frame, so this never compounds
        if (route !== null && routeTrips !== null) {
          const dim = routeDim(map.getZoom());
          for (let i = 0; i < all.length; i++) {
            const v = all[i];
            if (!routeTrips.has(v.id) && v.id !== selectedId) v.alpha *= dim;
          }
        }
        // a restored follow starts once the trip is on screen (its clock may not have synced before)
        if (pending.armed()) {
          const id = pending.poll(wall, (i) => i === selectedId && detailState === 'ready' && !!findVehicle(all, i));
          if (id !== null) follow.start(id);
          else if (!pending.armed()) {
            writeHash(); // expired: follow=1 leaves the URL
            followed = false;
          }
        }
        const followId = follow.following();
        if (followId !== null && eases.running() && map.isMoving()) {
          easedAway = true;
        } else if (followId !== null) {
          if (easedAway) follow.resume();
          easedAway = false;
          // the vehicle is shown at the middle of the map the open panel leaves free (an offset, so the
          // map keeps no padding once follow ends)
          const off = followOffset({ w: container.clientWidth, h: container.clientHeight }, panelBox.rect);
          const cmd = follow.frame(
            findVehicle(all, followId),
            () => {
              const c = map.getContainer();
              const p = map.unproject([c.clientWidth / 2 + off.x, c.clientHeight / 2 + off.y]);
              return { lon: p.lng, lat: p.lat };
            },
            wall,
          );
          if (cmd) map.easeTo({ center: [cmd.lon, cmd.lat], offset: [off.x, off.y], duration: 0, animate: false });
          followed = follow.following() !== null;
        }
        vehicles.setUnderlay(stopLayers.layers(performance.now()));
        vehicles.update(all, map.getZoom(), debugSelected ?? selectedId);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    const onVisible = () => {
      if (document.visibilityState === 'visible') live.wake();
    };
    document.addEventListener('visibilitychange', onVisible);
    const onOnline = () => {
      offline = false;
      live.wake();
    };
    const onOffline = () => (offline = true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      selectRef = () => {};
      selectStopRef = () => {};
      openStopRef = () => {};
      findStopRef = () => {};
      openTripRef = () => {};
      writeHashRef = () => {};
      window.removeEventListener('hashchange', onHashChange);
      cancelEaseEnd();
      panelBox.stop();
      clearInterval(clockTimer);
      clearInterval(formationTimer);
      views.cancel();
      hashes.cancel();
      selection.destroy();
      stopSelection.destroy();
      stopsView.destroy();
      cancelAnimationFrame(raf);
      cancelAnimationFrame(debugRaf);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      unsubStatus();
      unsubFeeds();
      live.destroy();
      vehicles.destroy(map);
      router.destroy();
      positionLayer.destroy();
      position.destroy();
      routeRef = undefined;
      map.remove();
    };
  });
</script>

<svelte:head>
  <title>{pageTitle}</title>
</svelte:head>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape' && route?.picking) {
      routeRef?.cancelPick();
    } else if (e.key === 'Escape' && (selectedId !== null || stopId !== null)) {
      selectRef(null);
      selectStopRef(null);
      container.focus();
    } else if (e.key === 'Escape' && route !== null) {
      routeRef?.close();
      container.focus();
    }
  }}
/>

<!-- before the map in the document, so the keyboard reaches them before the map's own controls -->
<!-- the stop search; "Route" on a result takes the same path as the stop panel's "Route here" -->
<SearchBox
  onchoose={(s) => findStopRef(s)}
  onroute={(s) => {
    selectRef(null);
    selectStopRef(null);
    routeRef?.open({ id: s.id, name: s.name });
  }}
/>
<StatusLine status={forcedSilence || offline ? 'reconnecting' : status} {ready} {feeds} {lastContact} error={loadError} formations={creditFormations} />
<div class="map" bind:this={container} tabindex="-1" role="region" aria-label="Map of running public transport vehicles"></div>
{#if selectedId !== null}
  {#key selectedId}
  <TripPanel
    {detail}
    {formation}
    state={detailState}
    {nowSec}
    live={status === 'live'}
    {followed}
    {focusOnOpen}
    bind:el={panelEl}
    ontogglefollow={() => toggleFollowRef()}
    onstop={(id) => openStopRef(id)}
    onclose={() => {
      selectRef(null);
      container.focus();
    }}
  />
  {/key}
{:else if stopId !== null}
  {#key stopId}
  <StopPanel
    {board}
    state={boardState}
    nowSec={boardNow}
    live={status === 'live'}
    {focusOnOpen}
    bind:el={panelEl}
    onselecttrip={(id) => openTripRef(id)}
    onclose={() => {
      selectStopRef(null);
      container.focus();
    }}
  >
    {#snippet actions(stop)}
      <!-- the route takes the stop panel's place; this click is what lets the browser be asked for the position -->
      <button
        onclick={() => {
          const to = { id: stop.id, name: stop.name }; // read first: closing the stop empties `stop`
          selectStopRef(null);
          routeRef?.open(to);
        }}>Route here</button
      >
    {/snippet}
  </StopPanel>
  {/key}
{/if}
{#if route !== null}
  {#key route.destination.id}
  <JourneyPanel
    destination={route.destination}
    origin={route.origin}
    source={route.source}
    geo={route.geo}
    picking={route.picking}
    bind:el={journeyEl}
    {focusOnOpen}
    onpick={() => routeRef?.pick()}
    oncancelpick={() => routeRef?.cancelPick()}
    hidden={selectedId !== null || stopId !== null}
    onjourney={(j) => {
      routeTrips = j ? new Set(j.legs.flatMap((l) => (l.kind === 'ride' ? [l.trip.id] : []))) : null;
      routeRef?.show(j);
    }}
    onride={(id) => showTripRef(id)}
    onlocate={() => routeRef?.locate()}
    onclose={() => {
      routeRef?.close();
      container.focus();
    }}
  />
  {/key}
{/if}

<style>
  .map {
    position: fixed;
    inset: 0;
  }
  .map:focus {
    outline: none;
  }
</style>
