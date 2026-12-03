<script lang="ts">
  import { onMount } from 'svelte';
  import { JourneyError, fetchJourneys, journeySummary, legRows, type GeoState, type Journey, type LatLon } from './lib/journey';

  let {
    destination,
    origin,
    geo = 'located',
    at,
    hidden = false,
    focusOnOpen = true,
    el = $bindable(),
    onjourney = () => {},
    onride,
    onlocate,
    onclose,
  }: {
    /** The stop to reach; any platform of its station counts. */
    destination: { id: string; name: string };
    /** Where the journey starts; null while the position is not known (see `geo`). */
    origin: LatLon | null;
    /** Why `origin` is null: what the browser said about the user's position. */
    geo?: GeoState['status'];
    /** Earliest departure; the server's clock when left out. */
    at?: Date;
    /** Keeps the panel (and its journeys) but shows nothing: a trip panel is open over it. */
    hidden?: boolean;
    focusOnOpen?: boolean;
    el?: HTMLElement;
    /** The journey on show changed (null: none, or still loading): draw it. */
    onjourney?: (j: Journey | null) => void;
    /** The user picked a ride: show that trip. */
    onride: (tripId: string) => void;
    /** The user asks to look for their position again; without it no such button is shown. */
    onlocate?: () => void;
    onclose: () => void;
  } = $props();

  type Phase = 'loading' | 'ready' | 'none' | 'error';
  let phase = $state<Phase>('loading');
  let failure = $state<JourneyError['kind']>('failed');
  let journeys = $state<Journey[]>([]);
  let chosen = $state(0);
  let attempt = $state(0); // bumped by "Try again"

  const headingId = $props.id();
  let heading = $state<HTMLHeadingElement>();
  onMount(() => {
    if (focusOnOpen) heading?.focus();
  });

  // One request per destination, origin and time; a newer one cancels the one before.
  $effect(() => {
    const from = origin;
    const to = destination.id;
    const when = at;
    void attempt;
    journeys = [];
    chosen = 0;
    if (!from) return;
    phase = 'loading';
    const ctl = new AbortController();
    fetchJourneys(from, to, { at: when, signal: ctl.signal }).then(
      (r) => {
        journeys = r.journeys;
        phase = r.journeys.length ? 'ready' : 'none';
      },
      (e) => {
        if (ctl.signal.aborted) return;
        failure = e instanceof JourneyError ? e.kind : 'failed';
        phase = 'error';
      },
    );
    return () => ctl.abort();
  });

  const shown = $derived(phase === 'ready' ? (journeys[chosen] ?? null) : null);
  $effect(() => onjourney(shown));

  const rows = $derived(shown ? legRows(shown, destination.name) : []);
  const summary = $derived(shown ? journeySummary(shown) : null);

  const WAITING: Record<GeoState['status'], string> = {
    idle: 'Your position is needed to find a route.',
    locating: 'Finding your position…',
    denied: 'The browser did not share your position. Allow location for this site to get a route from where you are.',
    unavailable: 'This browser cannot tell your position.',
    failed: 'Your position could not be found.',
    located: 'Finding your position…',
  };
  const FAILED: Record<JourneyError['kind'], string> = {
    'unknown-stop': 'This stop is not in the timetable any more.',
    'no-stop-near': 'There is no stop within 4 km of your position.',
    invalid: 'The route could not be asked for.',
    failed: 'Could not load a route.',
  };
</script>

<div class="drawer" class:hidden bind:this={el} role="region" aria-labelledby={headingId} aria-busy={origin !== null && phase === 'loading'}>
  <header>
    <h2 id={headingId} bind:this={heading} tabindex="-1">Route to {destination.name}</h2>
    <p class="sr" role="status" aria-live="polite">{summary ? `Route found: ${summary.times}, ${summary.duration}, ${summary.changes}` : ''}</p>
    <div class="actions">
      <button class="close" onclick={onclose}>Close</button>
    </div>
  </header>
  {#if origin === null}
    <p class="text">{WAITING[geo]}</p>
    {#if onlocate && geo !== 'locating' && geo !== 'unavailable'}
      <button class="again" onclick={onlocate}>Find my position</button>
    {/if}
  {:else if phase === 'loading'}
    <p class="text">Finding a route…</p>
  {:else if phase === 'error'}
    <p class="text">{FAILED[failure]}</p>
    {#if failure === 'failed'}
      <button class="again" onclick={() => attempt++}>Try again</button>
    {/if}
  {:else if phase === 'none' || !shown || !summary}
    <p class="text">No route to {destination.name} in the next 24 hours.</p>
  {:else}
    <div class="body">
      {#if journeys.length > 1}
        <div class="options" role="group" aria-label="Departures">
          {#each journeys as j, i (i)}
            {@const s = journeySummary(j)}
            <button class="option" aria-pressed={i === chosen} onclick={() => (chosen = i)}>
              <span class="times">{s.times}</span>
              <span class="meta">{s.duration} · {s.changes}</span>
            </button>
          {/each}
        </div>
      {:else}
        <p class="what"><span class="times">{summary.times}</span> · {summary.duration} · {summary.changes}</p>
      {/if}
      <ol>
        {#each rows as r, i (i)}
          {#if r.kind === 'walk'}
            <li class="walk"><span class="stop">{r.title}</span><span class="detail">{r.detail}</span></li>
          {:else if r.kind === 'change'}
            <li class="walk"><span class="stop">{r.title}</span></li>
          {:else if r.kind === 'ride'}
            <li class="leg">
              <button class="ride" onclick={() => onride(r.tripId)} aria-label={`${r.title} to ${r.headsign}, ${r.board.time} from ${r.board.name}: show this trip`}>
                <span class="line">
                  <span class="badge" style:background={r.color} style:color={r.ink}>{r.title}</span>
                  <span class="stop">to {r.headsign}</span>
                </span>
                <span class="call">
                  <span class="time">{r.board.time}</span>
                  <span class="stop">{r.board.name}</span>
                  {#if r.board.delay}<span class="delay">{r.board.delay}</span>{/if}
                </span>
                <span class="call">
                  <span class="time">{r.alight.time}</span>
                  <span class="stop">{r.alight.name}</span>
                  {#if r.alight.delay}<span class="delay">{r.alight.delay}</span>{/if}
                </span>
                <span class="detail">{r.stops}</span>
              </button>
            </li>
          {:else}
            <li class="next"><span class="stop">Arrive {r.name}</span><span class="time">{r.time}</span></li>
          {/if}
        {/each}
      </ol>
      <p class="note">Planned on the timetable; delays are shown, not planned around. Walks are straight-line estimates.</p>
    </div>
  {/if}
</div>

<style>
  /* The same drawer as TripPanel: same place, tokens and rows. */
  .drawer {
    position: fixed;
    z-index: var(--z-chrome);
    box-sizing: border-box;
    right: 0;
    top: calc(3 * var(--target) + 4 * var(--rule-w)); /* below zoom and compass */
    max-height: calc(100dvh - 3 * var(--target) - 4 * var(--rule-w) - var(--target)); /* stops above the attribution */
    width: var(--panel-w);
    max-width: 100%;
    display: flex;
    flex-direction: column;
    background: var(--color-paper);
    border-top: var(--rule-w) solid var(--color-rule-strong);
    border-left: var(--rule-w) solid var(--color-rule-strong);
    border-radius: var(--radius);
    animation: drawer-in var(--dur-minor) var(--ease-out);
  }
  .drawer.hidden {
    display: none;
  }
  @keyframes drawer-in {
    from {
      opacity: 0;
      transform: translateX(var(--space-2));
    }
  }
  header {
    flex: none;
    display: flex;
    justify-content: space-between;
    align-items: center;
    min-height: var(--target);
    padding-left: var(--space-3);
    border-bottom: var(--rule-w) solid var(--color-rule);
  }
  h2 {
    margin: 0;
    min-width: 0;
    font-size: var(--text-md);
    font-weight: var(--weight-strong);
    line-height: var(--leading-tight);
    overflow-wrap: anywhere;
  }
  h2:focus {
    outline: none;
  }
  .actions {
    flex: none;
    display: flex;
  }
  button {
    box-sizing: border-box;
    min-height: var(--target);
    padding: 0 var(--space-3);
    background: transparent;
    border: 0;
    border-radius: var(--radius);
    color: var(--color-ink-2);
    font: inherit;
    cursor: pointer;
  }
  @media (hover: hover) {
    button:hover {
      background: var(--color-paper-2);
    }
  }
  button:active {
    background: var(--color-rule);
  }
  button:focus-visible {
    outline: var(--ring-w) solid var(--color-focus);
    outline-offset: calc(-1 * var(--ring-w));
  }
  .body {
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .text,
  .what,
  .note {
    margin: 0;
    padding: var(--space-3);
    line-height: var(--leading-body);
  }
  .what {
    overflow-wrap: anywhere;
  }
  .note {
    border-top: var(--rule-w) solid var(--color-rule);
    color: var(--color-muted);
    font-size: var(--text-xs);
  }
  .again {
    display: block;
    width: 100%;
    text-align: left;
    border-top: var(--rule-w) solid var(--color-rule);
    text-decoration: underline;
    text-decoration-color: var(--color-rule-strong);
    text-underline-offset: 3px;
  }
  .options {
    display: flex;
  }
  .option {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-3);
    text-align: left;
  }
  .option + .option {
    border-left: var(--rule-w) solid var(--color-rule);
  }
  .option[aria-pressed='true'] {
    color: var(--color-ink);
    box-shadow: inset 0 calc(-1 * var(--ring-w)) 0 var(--color-ink);
  }
  .times {
    font-weight: var(--weight-strong);
    color: var(--color-ink);
  }
  .meta {
    color: var(--color-muted);
    font-size: var(--text-xs);
  }
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    display: flex;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-3);
    border-top: var(--rule-w) solid var(--color-rule);
  }
  li.leg {
    padding: 0;
  }
  .walk {
    color: var(--color-ink-2);
  }
  .ride {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-3);
    color: var(--color-ink);
    text-align: left;
  }
  .line,
  .call {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
  }
  .badge {
    flex: none;
    padding: 0 var(--space-1);
    font-weight: var(--weight-strong);
    line-height: var(--leading-body);
  }
  .stop {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .time {
    flex: none;
  }
  .call .time {
    font-weight: var(--weight-medium);
  }
  .delay,
  .detail {
    flex: none;
    color: var(--color-muted);
  }
  .ride .detail {
    font-size: var(--text-xs);
  }
  .next {
    font-weight: var(--weight-strong);
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  @media (max-width: 39.99rem) /* 640 px: bottom sheet */ {
    .drawer {
      top: auto;
      bottom: var(--target); /* above the attribution */
      left: 0;
      width: auto;
      max-width: none;
      max-height: min(24rem, 55dvh);
      border-left: 0;
      animation-name: sheet-in;
    }
  }
  @keyframes sheet-in {
    from {
      opacity: 0;
      transform: translateY(var(--space-2));
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .drawer {
      animation-duration: var(--dur-micro);
      animation-name: none;
    }
  }
</style>
