<script lang="ts">
  import type { Basemap } from './lib/basemap';

  let { value, onchange }: { value: Basemap; onchange: (b: Basemap) => void } = $props();
</script>

<!-- The label stays "Aerial"; pressed means the aerial imagery is on. -->
<button type="button" aria-pressed={value === 'aerial'} onclick={() => onchange(value === 'aerial' ? 'dark' : 'aerial')}>Aerial</button>

<style>
  /* inside a maplibre control group, under the zoom buttons: the group's border, hover, active and focus-ring rules apply */
  button {
    width: auto;
    min-width: var(--target);
    padding: 0 var(--space-3);
    color: var(--color-ink-2);
    font: var(--weight-regular) var(--text-sm) / var(--leading-tight) var(--font-ui);
  }
  button[aria-pressed='true'] {
    color: var(--color-ink);
    font-weight: var(--weight-strong);
    box-shadow: inset 0 calc(-1 * var(--ring-w)) 0 var(--color-ink);
  }
</style>
