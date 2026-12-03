<script lang="ts">
  import { onMount } from 'svelte';
  import type { FeedStatus } from './lib/api';
  import { ageText, statusWord, type Status } from './lib/live';

  let {
    status,
    ready,
    feeds,
    lastContact,
    error = '',
    formations = false,
  }: { status: Status; ready: boolean; feeds: FeedStatus[]; lastContact: () => number; error?: string; formations?: boolean } = $props();

  let open = $state(false);
  let strip = $state<HTMLButtonElement>();
  let closeBtn = $state<HTMLButtonElement>();

  // Only this value changes once a second; it feeds the one text node of the age tail.
  let now = $state(Date.now());

  const word = $derived(statusWord(status, ready));
  const showAge = $derived(status === 'live' || status === 'reconnecting');
  const age = $derived(ageText(now - lastContact()));
  const realtimeText = (r: string) =>
    r === 'live' ? 'Delays live' : r === 'stale' ? 'Delays stale' : 'Timetable only';

  onMount(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      clearInterval(timer);
      timer = undefined;
    };
    const start = () => {
      stop();
      now = Date.now();
      timer = setInterval(() => (now = Date.now()), 1000);
    };
    const onVisibility = () => (document.hidden ? stop() : start());
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });

  function toggle() {
    if (open) return close();
    open = true;
    queueMicrotask(() => closeBtn?.focus());
  }
  function close() {
    open = false;
    strip?.focus();
  }
  function onKey(e: KeyboardEvent) {
    if (open && e.key === 'Escape') close();
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="dock">
  <button
    class="strip"
    bind:this={strip}
    onclick={toggle}
    aria-expanded={open}
    aria-controls={open ? 'feeds-panel' : undefined}
    aria-haspopup="dialog"
  >
    <span class="word">{word}</span>{#if showAge}<span class="age" aria-hidden="true">{status === 'live' ? ', updated ' : ' last update '}{age}</span>{/if}
  </button>
  <span class="sr-only" role="status">{word}</span>

  {#if open}
    <div class="panel" id="feeds-panel" role="dialog" aria-labelledby="feeds-title">
      <header>
        <h2 id="feeds-title">Data feeds</h2>
        <button class="close" bind:this={closeBtn} onclick={close}>Close</button>
      </header>
      <p class="note">Vehicle positions are estimated from timetables and reported delays.</p>
      {#if feeds.length}
        <ul class="feeds">
          {#each feeds as f (f.id)}
            <li>
              <span class="feed-name">{f.name}</span>
              <span class="feed-state">{status === 'reconnecting' ? 'Reconnecting…' : realtimeText(f.realtime)}</span>
              <span class="feed-attr">{f.attribution}</span>
              {#if f.error}<span class="feed-error">Last update failed: {f.error}</span>{/if}
            </li>
          {/each}
        </ul>
      {:else if error}
        <p class="empty">Timetable not loaded: {error}</p>
      {:else}
        <p class="empty">No feed information yet.</p>
      {/if}
      {#if formations}<p class="note credit">Train formations: opentransportdata.swiss</p>{/if}
    </div>
  {/if}
</div>

<style>
  .dock {
    --shift: var(--space-2);
    position: fixed;
    left: 0;
    bottom: 0;
    z-index: var(--z-chrome);
    display: flex;
    flex-direction: column-reverse; /* panel sits above the strip */
    align-items: flex-start;
    max-width: 100%;
    pointer-events: none; /* the dock box spans the top edge on narrow screens; only its children take input */
  }
  .strip,
  .panel {
    pointer-events: auto;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .strip {
    box-sizing: border-box;
    min-height: var(--target);
    padding: 0 var(--space-3);
    display: inline-flex;
    align-items: center;
    white-space: nowrap;
    background: var(--color-paper-veil);
    border: 0;
    border-top: var(--rule-w) solid var(--color-rule-strong);
    border-right: var(--rule-w) solid var(--color-rule-strong);
    border-radius: var(--radius);
    color: var(--color-ink);
    font: var(--weight-regular) var(--text-sm) / var(--leading-tight) var(--font-ui);
    font-variant-numeric: tabular-nums; /* the font shorthand resets it */
    cursor: pointer;
  }
  .word {
    font-weight: var(--weight-strong);
    text-decoration: underline;
    text-decoration-color: var(--color-rule-strong);
    text-underline-offset: 3px;
  }
  .age {
    color: var(--color-muted);
    white-space: pre;
  }
  .strip[aria-expanded='true'] {
    background: var(--color-paper);
  }
  @media (hover: hover) {
    .strip:hover,
    .close:hover {
      background: var(--color-paper-2);
    }
  }
  .strip:active,
  .close:active {
    background: var(--color-rule);
  }
  .strip:focus-visible,
  .close:focus-visible {
    outline: var(--ring-w) solid var(--color-focus);
    outline-offset: calc(-1 * var(--ring-w));
  }

  .panel {
    box-sizing: border-box;
    width: var(--panel-w);
    max-width: 100%;
    max-height: min(24rem, calc(100dvh - 8rem));
    overflow-y: auto;
    overscroll-behavior: contain;
    background: var(--color-paper);
    border-top: var(--rule-w) solid var(--color-rule-strong);
    border-right: var(--rule-w) solid var(--color-rule-strong);
    border-radius: var(--radius);
    animation: panel-in var(--dur-minor) var(--ease-out);
  }
  @keyframes panel-in {
    from {
      opacity: 0;
      transform: translateY(var(--shift));
    }
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    min-height: var(--target);
    padding-left: var(--space-3);
    border-bottom: var(--rule-w) solid var(--color-rule);
  }
  h2 {
    margin: 0;
    font-size: var(--text-md);
    font-weight: var(--weight-strong);
    line-height: var(--leading-tight);
  }
  .close {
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
  .note,
  .empty {
    margin: 0;
    padding: var(--space-3);
    color: var(--color-ink-2);
    line-height: var(--leading-body);
  }
  .feeds {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: var(--space-3);
    row-gap: var(--space-1);
    padding: var(--space-3);
    border-top: var(--rule-w) solid var(--color-rule);
  }
  .feed-name {
    font-weight: var(--weight-medium);
  }
  .feed-state {
    color: var(--color-ink-2);
    white-space: nowrap;
  }
  .feed-error {
    grid-column: 1 / -1;
    color: var(--color-ink-2);
    overflow-wrap: anywhere;
  }
  .feed-attr {
    grid-column: 1 / -1;
    color: var(--color-muted);
    font-size: var(--text-xs);
    line-height: var(--leading-body);
    overflow-wrap: anywhere;
  }

  @media (max-width: 35.99rem) /* 576 px: strip plus attribution would meet below this */ {
    .dock {
      --shift: calc(-1 * var(--space-2));
      top: 0;
      bottom: auto;
      right: 0;
      flex-direction: column;
    }
    .strip {
      border-top: 0;
      border-bottom: var(--rule-w) solid var(--color-rule-strong);
    }
    .panel {
      width: calc(100% - var(--target)); /* leaves the zoom column free */
      max-height: calc(100dvh - 5rem);
      border-top: 0;
      border-bottom: var(--rule-w) solid var(--color-rule-strong);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .panel {
      --shift: 0px;
      animation-duration: var(--dur-micro);
    }
  }
</style>
