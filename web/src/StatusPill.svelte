<script lang="ts">
  import type { FeedStatus } from './lib/api';
  import type { Status } from './lib/live';

  let { status, feeds }: { status: Status; feeds: FeedStatus[] } = $props();

  let open = $state(false);
  let pill = $state<HTMLButtonElement>();
  let closeBtn = $state<HTMLButtonElement>();

  const label = $derived(
    status === 'live' ? 'Live' : status === 'timetable' ? 'Timetable only' : 'Reconnecting…',
  );
  const realtimeText = (r: string) =>
    r === 'live' ? 'real-time delays live' : r === 'stale' ? 'real-time delays stale' : 'timetable only';

  function toggle() {
    open = !open;
    if (open) queueMicrotask(() => closeBtn?.focus());
  }
  function close() {
    open = false;
    pill?.focus();
  }
  function onKey(e: KeyboardEvent) {
    if (open && e.key === 'Escape') close();
  }
</script>

<svelte:window onkeydown={onKey} />

<div class="wrap">
  {#if open}
    <div class="sheet" role="dialog" aria-label="Data status">
      <div class="head">
        <h2>Data</h2>
        <button class="close" bind:this={closeBtn} onclick={close} aria-label="Close">×</button>
      </div>
      <ul>
        {#each feeds as f (f.id)}
          <li>
            <strong>{f.name}</strong>
            <span class="rt">{realtimeText(f.realtime)}</span>
            <span class="attr">{f.attribution}</span>
          </li>
        {/each}
      </ul>
      <p>Vehicle positions are estimated from timetables and reported delays.</p>
    </div>
  {/if}
  <button class="pill" bind:this={pill} onclick={toggle} aria-expanded={open} aria-haspopup="dialog">
    <span class="dot {status}" aria-hidden="true"></span>
    {label}
  </button>
</div>

<style>
  .wrap {
    position: fixed;
    left: max(12px, env(safe-area-inset-left));
    bottom: max(12px, env(safe-area-inset-bottom));
    z-index: 5;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    max-width: calc(100vw - 24px);
    color: #e8ecf3;
    font-size: 14px;
  }
  .pill,
  .sheet {
    background: rgba(14, 18, 27, 0.88);
    border: 1px solid rgba(255, 255, 255, 0.18);
    backdrop-filter: blur(8px);
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 14px;
    border-radius: 999px;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .pill:focus-visible,
  .close:focus-visible {
    outline: 3px solid #8ecbff;
    outline-offset: 2px;
  }
  .dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #9aa4b2;
  }
  .dot.live {
    background: #80ed99;
    box-shadow: 0 0 8px #80ed99;
  }
  .dot.timetable {
    background: #9aa4b2;
  }
  .dot.reconnecting {
    background: #f7b32b;
    animation: pulse 1.2s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.3;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .dot.reconnecting {
      animation: none;
    }
  }
  .sheet {
    width: 320px;
    max-width: 100%;
    box-sizing: border-box;
    padding: 12px 16px 14px;
    border-radius: 12px;
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  h2 {
    margin: 0;
    font-size: 15px;
  }
  .close {
    background: none;
    border: 0;
    color: inherit;
    font-size: 22px;
    line-height: 1;
    padding: 4px 8px;
    cursor: pointer;
    border-radius: 6px;
  }
  ul {
    list-style: none;
    margin: 8px 0;
    padding: 0;
  }
  li {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px 0;
    border-top: 1px solid rgba(255, 255, 255, 0.12);
  }
  .rt,
  .attr {
    color: #b7c0cf;
    font-size: 13px;
  }
  p {
    margin: 6px 0 0;
    color: #cdd5e2;
    font-size: 13px;
    line-height: 1.4;
  }
</style>
