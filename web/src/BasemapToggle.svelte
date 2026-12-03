<script lang="ts">
  import type { Basemap } from './lib/basemap';

  let { value, onchange }: { value: Basemap; onchange: (b: Basemap) => void } = $props();
</script>

<!-- The label stays "Aerial"; pressed means the aerial imagery is on. -->
<button type="button" class="toggle" aria-pressed={value === 'aerial'} onclick={() => onchange(value === 'aerial' ? 'dark' : 'aerial')}>Aerial</button>

<style>
  /* Inside a maplibre control group, under the zoom buttons: the group's border, hover, active and focus-ring rules apply.
     `.toggle` (with the component's own class) outranks the group's `button` width rule whatever the CSS order. The pressed
     state changes colour and draws an underline as a background (the group's focus rule clears box-shadow); never the width. */
  button.toggle {
    width: auto;
    min-width: var(--target);
    padding: 0 var(--space-3);
    color: var(--color-ink-2);
    font: var(--weight-regular) var(--text-sm) / var(--leading-tight) var(--font-ui);
  }
  button.toggle[aria-pressed='true'] {
    color: var(--color-ink);
    background-image: linear-gradient(var(--color-ink), var(--color-ink));
    background-size: 100% var(--ring-w);
    background-position: bottom;
    background-repeat: no-repeat;
  }
</style>
