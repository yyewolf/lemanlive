<script lang="ts">
  import { onMount } from 'svelte';
  import type { TripDetail } from './lib/api';
  import { panelModel } from './lib/detail';
  import { describeFormation, type Formation } from './lib/formation';

  let {
    detail,
    formation = null,
    state: phase,
    nowSec,
    live,
    followed,
    focusOnOpen = true,
    ontogglefollow,
    onstop,
    el = $bindable(),
    onclose,
  }: {
    detail: TripDetail | null;
    /** The train's real cars, when the server knows them. */
    formation?: Formation | null;
    state: 'loading' | 'ready' | 'gone' | 'error';
    /** server time, unix seconds */
    nowSec: number;
    /** real-time delays are being received */
    live: boolean;
    followed: boolean;
    /** False when the trip was opened by a link on load: the user did nothing, so focus stays put. */
    focusOnOpen?: boolean;
    el?: HTMLElement;
    ontogglefollow: () => void;
    /** A stop of the list was chosen: open that stop. Without it the names are plain text. */
    onstop?: (stopId: string) => void;
    onclose: () => void;
  } = $props();

  let showEarlier = $state(false);
  const headingId = $props.id();
  let heading = $state<HTMLHeadingElement>();
  // The panel is keyed on the trip, so it mounts once per selection: move focus to its heading.
  onMount(() => {
    if (focusOnOpen) heading?.focus();
  });
  const model = $derived(detail ? panelModel(detail, nowSec, live && detail.delays != null) : null);
  const earlier = $derived(model ? model.stops.filter((s) => s.passed) : []);
  const shown = $derived(model ? model.stops.filter((s) => showEarlier || !s.passed) : []);
  const firstNext = $derived(model ? model.stops.findIndex((s) => !s.passed) : -1);
  const cars = $derived(formation?.cars.length ? formation : null);
  const classOf = (c: Formation['cars'][number]) => (c.traction ? '' : c.first > 0 && c.second > 0 ? '1 2' : c.first > 0 ? '1' : c.second > 0 ? '2' : '');
  const firstShown = $derived(model && firstNext >= 0 ? model.stops[firstNext] : undefined);
</script>

<div class="drawer" bind:this={el} role="region" aria-labelledby={headingId} aria-busy={!model && phase === 'loading'}>
  <header>
    <h2 id={headingId} bind:this={heading} tabindex="-1">{model ? model.title : 'Trip'}</h2>
    <!-- the title arriving after load is announced politely; focus stays where it is -->
    <p class="sr" role="status" aria-live="polite">{model ? `${model.title} trip details loaded` : ''}</p>
    <div class="actions">
      <button class="follow" aria-pressed={followed} onclick={ontogglefollow}>Follow</button>
      <button class="close" onclick={onclose}>Close</button>
    </div>
  </header>
  {#if phase === 'gone'}
    <p class="text">This trip is no longer in the timetable.</p>
  {:else if !model && phase === 'error'}
    <p class="text">Could not load this trip. Trying again automatically.</p>
  {:else if !model}
    <p class="text">Loading trip…</p>
  {:else}
    <div class="body">
      <p class="what">{model.destination ? `${model.kind} to ${model.destination}` : model.kind}</p>
      {#if cars}
        <div class="train">
          <p class="count">{cars.cars.length} {cars.cars.length === 1 ? 'car' : 'cars'} · {Math.round(cars.length)} m</p>
          <div class="strip" role="img" aria-label={describeFormation(cars)}>
            {#each cars.cars as c, i (i)}
              <span class="car" class:closed={c.closed} style:flex-grow={c.length} aria-hidden="true">{classOf(c)}{#if c.restaurant}<span class="mark">R</span>{/if}</span>
            {/each}
          </div>
        </div>
      {/if}
      <dl>
        <div><dt>Status</dt><dd>{model.delay}</dd></div>
      </dl>
      {#if earlier.length}
        <button class="earlier" onclick={() => (showEarlier = !showEarlier)} aria-expanded={showEarlier}>
          {showEarlier ? 'Hide earlier stops' : 'Show earlier stops'}
        </button>
      {/if}
      <ol>
        {#each shown as s, i (i)}
          <li class:passed={s.passed} class:next={s === firstShown}>
            <span class="stop">{#if onstop && s.id}<button class="to-stop" onclick={() => onstop(s.id)}>{s.name}</button>{:else}{s.name}{/if}</span>
            <span class="time">{#if s.expected}<s><span class="sr">scheduled </span>{s.scheduled}</s> <span class="sr">expected </span>{s.expected}{:else}{s.scheduled}{/if}</span>
          </li>
        {/each}
      </ol>
      <!-- after the stops: on a phone's short sheet these two lines took the place of the next stops -->
      {#if model.operator}
        <dl class="after">
          <div><dt>Operator</dt><dd>{model.operator}</dd></div>
        </dl>
      {/if}
      <p class="note">Estimated position from the timetable and reported delays.</p>
    </div>
  {/if}
</div>

<style>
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
  .actions {
    flex: none;
    display: flex;
  }
  .follow[aria-pressed='true'] {
    color: var(--color-ink);
    font-weight: var(--weight-strong);
    box-shadow: inset 0 calc(-1 * var(--ring-w)) 0 var(--color-ink);
  }
  button {
    box-sizing: border-box;
    height: var(--target);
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
    padding-bottom: var(--space-2);
    overflow-wrap: anywhere;
  }
  .note {
    padding-top: var(--space-2);
    color: var(--color-muted);
    font-size: var(--text-xs);
  }
  .train {
    padding: var(--space-2) var(--space-3) var(--space-3);
    border-top: var(--rule-w) solid var(--color-rule);
  }
  .count {
    margin: 0 0 var(--space-2);
    color: var(--color-ink-2);
  }
  .strip {
    display: flex;
    gap: var(--rule-w);
  }
  .car {
    box-sizing: border-box;
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--rule-w);
    height: calc(var(--space-4) + var(--space-1));
    background: var(--color-paper-2);
    border: var(--rule-w) solid var(--color-ink-2);
    border-radius: var(--radius);
    color: var(--color-ink);
    font-size: var(--text-xs);
    line-height: var(--leading-tight);
    overflow: hidden;
  }
  .car.closed {
    background: transparent;
    border-color: var(--color-rule);
    color: var(--color-muted);
  }
  .mark {
    font-weight: var(--weight-strong);
  }
  dl {
    margin: 0;
  }
  dl div {
    display: flex;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-3);
    border-top: var(--rule-w) solid var(--color-rule);
  }
  dt {
    color: var(--color-ink-2);
  }
  dd {
    margin: 0;
    font-weight: var(--weight-medium);
    text-align: right;
  }
  .earlier {
    display: block;
    width: 100%;
    text-align: left;
    border-top: var(--rule-w) solid var(--color-rule);
    text-decoration: underline;
    text-decoration-color: var(--color-rule-strong);
    text-underline-offset: 3px;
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
  .stop {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  /* a stop's name opens that stop: it reads as the text it was, and shows it is a control on hover and focus */
  .to-stop {
    height: auto;
    padding: 0;
    color: inherit;
    font-weight: inherit;
    text-align: left;
    overflow-wrap: anywhere;
  }
  @media (hover: hover) {
    .to-stop:hover {
      background: transparent;
      text-decoration: underline;
      text-decoration-color: var(--color-rule-strong);
      text-underline-offset: 3px;
    }
  }
  .to-stop:focus-visible {
    outline-offset: var(--ring-w);
  }
  .time {
    flex: none;
  }
  .time s {
    color: var(--color-muted);
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  h2:focus {
    outline: none;
  }
  .passed {
    color: var(--color-muted);
  }
  .next {
    font-weight: var(--weight-strong);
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
