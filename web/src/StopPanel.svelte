<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import type { StopBoard } from './lib/api';
  import { boardModel } from './lib/stops';

  let {
    board,
    state: phase,
    nowSec,
    live,
    focusOnOpen = true,
    actions,
    el = $bindable(),
    onselecttrip,
    onclose,
  }: {
    board: StopBoard | null;
    state: 'loading' | 'ready' | 'gone' | 'error';
    /** server time, unix seconds */
    nowSec: number;
    /** real-time delays are being received */
    live: boolean;
    /** False when the stop was opened by a link on load: the user did nothing, so focus stays put. */
    focusOnOpen?: boolean;
    /**
     * Extra buttons for this stop, drawn in the header before Close once the stop has loaded. This is where an action
     * such as "Route here" goes: `{#snippet actions(stop)}<button onclick={() => routeTo(stop)}>Route here</button>{/snippet}`.
     * The stop carries its id, name and position. Buttons inside take the panel's button style.
     */
    actions?: Snippet<[StopBoard]>;
    el?: HTMLElement;
    /** A departure was chosen: open that trip. */
    onselecttrip: (tripId: string) => void;
    onclose: () => void;
  } = $props();

  const headingId = $props.id();
  let heading = $state<HTMLHeadingElement>();
  // The panel is keyed on the stop, so it mounts once per selection: move focus to its heading.
  onMount(() => {
    if (focusOnOpen) heading?.focus();
  });
  const model = $derived(board ? boardModel(board, nowSec, live) : null);
</script>

<div class="drawer" bind:this={el} role="region" aria-labelledby={headingId} aria-busy={!model && phase === 'loading'}>
  <header>
    <h2 id={headingId} bind:this={heading} tabindex="-1">{model ? model.title : 'Stop'}</h2>
    <!-- the name arriving after load is announced politely; focus stays where it is -->
    <p class="sr" role="status" aria-live="polite">{model ? `${model.title} departures loaded` : ''}</p>
    <div class="actions">
      {#if actions && board}{@render actions(board)}{/if}
      <button class="close" onclick={onclose}>Close</button>
    </div>
  </header>
  {#if phase === 'gone'}
    <p class="text">This stop is not in the timetable.</p>
  {:else if !model && phase === 'error'}
    <p class="text">Could not load this stop. Trying again automatically.</p>
  {:else if !model}
    <p class="text">Loading stop…</p>
  {:else}
    <div class="body">
      {#if model.kinds}<p class="what">{model.kinds}</p>{/if}
      <h3>Departures</h3>
      {#if model.rows.length === 0}
        <p class="text">No departures in the next four hours.</p>
      {:else}
        <ol>
          {#each model.rows as r, i (i)}
            <li>
              <button class="dep" class:cancelled={r.cancelled} onclick={() => onselecttrip(r.trip)}>
                <span class="line" style:border-color={r.color}>{r.title}</span>
                <span class="to"><span class="sr">to </span>{r.destination}{#if r.cancelled}<span class="flag"> Cancelled</span>{/if}</span>
                {#if r.platform}<span class="pl"><span class="sr">platform </span><span aria-hidden="true">Pl.&nbsp;</span>{r.platform}</span>{/if}
                <span class="time">{#if r.expected}<s><span class="sr">scheduled </span>{r.scheduled}</s> <span class="sr">expected </span>{r.expected}{:else}{r.scheduled}{/if}</span>
              </button>
            </li>
          {/each}
        </ol>
      {/if}
      <p class="note">From the timetable and reported delays.</p>
    </div>
  {/if}
</div>

<style>
  /* The same drawer as TripPanel.svelte (side drawer, bottom sheet under 640 px): keep the two in step. */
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
  h2:focus {
    outline: none;
  }
  h3 {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border-top: var(--rule-w) solid var(--color-rule);
    color: var(--color-ink-2);
    font-size: inherit;
    font-weight: var(--weight-regular);
  }
  .actions {
    flex: none;
    display: flex;
  }
  /* :global so buttons handed in through the `actions` snippet look like Close */
  .drawer :global(button) {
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
    .drawer :global(button:hover) {
      background: var(--color-paper-2);
    }
  }
  .drawer :global(button:active) {
    background: var(--color-rule);
  }
  .drawer :global(button:focus-visible) {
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
    border-top: var(--rule-w) solid var(--color-rule);
    color: var(--color-muted);
    font-size: var(--text-xs);
  }
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    border-top: var(--rule-w) solid var(--color-rule);
  }
  .drawer .dep {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
    width: 100%;
    height: auto;
    min-height: var(--target);
    padding: var(--space-2) var(--space-3);
    color: var(--color-ink);
    text-align: left;
  }
  .line {
    flex: none;
    box-sizing: border-box;
    min-width: 3.5rem;
    padding-left: var(--space-2);
    /* the line's colour as the map draws it; the name beside it carries the meaning */
    border-left: 3px solid var(--color-rule-strong);
    font-weight: var(--weight-strong);
  }
  .to {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .pl {
    flex: none;
    color: var(--color-muted);
  }
  .time {
    flex: none;
  }
  .time s {
    color: var(--color-muted);
  }
  .cancelled .to,
  .cancelled .time {
    color: var(--color-muted);
  }
  .flag {
    color: var(--color-ink);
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
