<script lang="ts">
  import { onMount } from 'svelte';
  import { createMap } from './lib/map';

  let container: HTMLDivElement;

  onMount(() => {
    const map = createMap(container);
    return () => map.remove();
  });
</script>

<div class="map" bind:this={container}></div>

<style>
  .map {
    position: fixed;
    inset: 0;
  }
</style>
