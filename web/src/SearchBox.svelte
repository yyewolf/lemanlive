<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { searchStops, type Stop } from './lib/api';
  import { StopSearch, modesText, searchNote, type SearchState } from './lib/stop-search';

  let {
    onchoose,
    onroute,
  }: {
    /** A result was chosen: show that stop. */
    onchoose: (stop: Stop) => void;
    /** "Route" on a result: plan a journey there. Without it the results have no such button. */
    onroute?: (stop: Stop) => void;
  } = $props();

  const uid = $props.id();
  const listId = `${uid}-list`;
  let open = $state(false);
  let s = $state<SearchState>({ query: '', phase: 'idle', results: [], active: -1 });
  let root = $state<HTMLElement>();
  let field = $state<HTMLInputElement>();
  let opener = $state<HTMLButtonElement>();
  // Enter pressed before the answer to the text just typed has come: its first result is taken when it does.
  let enterPending = false;

  const search = new StopSearch({
    search: (q, signal) => searchStops(q, signal),
    onState: (st) => {
      s = st;
      if (st.phase === 'loading') return;
      const first = enterPending ? st.results[0] : undefined;
      enterPending = false;
      if (first) choose(first);
    },
  });
  onDestroy(() => search.destroy());

  const note = $derived(searchNote(s));
  const count = $derived(s.results.length === 1 ? '1 stop' : `${s.results.length} stops`);

  async function show() {
    open = true;
    await tick();
    field?.focus();
    field?.select(); // typing replaces an earlier search instead of adding to it
  }
  function hide() {
    open = false;
    enterPending = false;
    search.reset();
  }
  async function dismiss() {
    hide();
    await tick();
    opener?.focus();
  }
  function choose(stop: Stop) {
    hide();
    onchoose(stop);
  }
  function route(stop: Stop) {
    hide();
    onroute?.(stop);
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        e.preventDefault(); // the caret stays where it is
        search.move(e.key === 'ArrowDown' ? 1 : -1);
        void tick().then(() => root?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }));
        break;
      case 'Enter': {
        e.preventDefault();
        const cur = search.current();
        if (s.phase === 'error') search.retry();
        else if (s.phase === 'loading') enterPending = !e.shiftKey;
        else if (cur && e.shiftKey && onroute) route(cur);
        else if (cur) choose(cur);
        break;
      }
      case 'Escape':
        e.preventDefault();
        e.stopPropagation(); // closes the search only, not the panel open behind it
        void dismiss();
        break;
    }
  }

  const typing = (t: EventTarget | null) =>
    t instanceof HTMLElement && (t.isContentEditable || t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement);
</script>

<svelte:window
  onkeydown={(e) => {
    // "/" from anywhere but a text field goes to the search
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
    e.preventDefault();
    void show();
  }}
/>

<div
  class="search"
  class:open
  role="search"
  bind:this={root}
  onfocusout={(e) => {
    // focus went elsewhere (a click on the map, Tab): the search closes. A press on the list keeps focus in the field.
    // The Search button losing focus is not that: it leaves the page as the field takes its place.
    if (open && e.target !== opener && !(e.relatedTarget instanceof Node && root?.contains(e.relatedTarget))) hide();
  }}
>
  {#if !open}
    <button class="opener" bind:this={opener} aria-keyshortcuts="/" onclick={show}>Search</button>
  {:else}
    <div class="bar">
      <input
        bind:this={field}
        type="text"
        inputmode="search"
        enterkeyhint="search"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        placeholder="Search stops"
        aria-label="Search stops"
        role="combobox"
        aria-expanded={s.results.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={s.active >= 0 ? `${uid}-o${s.active}` : undefined}
        aria-keyshortcuts="/"
        value={s.query}
        oninput={(e) => {
          enterPending = false;
          search.input(e.currentTarget.value);
        }}
        {onkeydown}
      />
      <button class="close" onclick={dismiss}>Close</button>
    </div>
    <!-- a press here must not take focus from the field: the search closes when focus leaves it -->
    <ul id={listId} role="listbox" aria-label="Stops" aria-busy={s.phase === 'loading'} hidden={s.results.length === 0} onmousedown={(e) => e.preventDefault()}>
      {#each s.results as r, i (r.id)}
        <!-- the keys act on the field (arrows, Enter, Shift+Enter); the row and its Route button are for the pointer -->
        <li role="presentation" class:active={i === s.active} onpointermove={() => search.setActive(i)}>
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <div class="opt" role="option" id="{uid}-o{i}" aria-selected={i === s.active} tabindex="-1" onclick={() => choose(r)}>
            <span class="name">{r.name}</span>
            <span class="modes">{modesText(r.modes)}</span>
          </div>
          {#if onroute}
            <button class="route" tabindex="-1" aria-label="Route to {r.name}" title="Route here (Shift+Enter)" onclick={() => route(r)}>Route</button>
          {/if}
        </li>
      {/each}
    </ul>
    <p class="note" class:sr={note === ''} role="status">{note || (s.phase === 'ready' ? count : '')}</p>
  {/if}
</div>

<style>
  /* Top left, the one corner the map's chrome leaves free: the zoom column is top right, the panels open on the right
     (or as a bottom sheet), the status line sits bottom left. On a phone the status line moves to the top edge and the
     search goes under it. */
  .search {
    position: fixed;
    z-index: var(--z-chrome);
    top: 0;
    left: 0;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    max-height: calc(100dvh - 2 * var(--target));
    border-right: var(--rule-w) solid var(--color-rule-strong);
    border-bottom: var(--rule-w) solid var(--color-rule-strong);
    border-radius: var(--radius);
    background: var(--color-paper-veil);
    color: var(--color-ink);
  }
  .search.open {
    width: var(--panel-w);
    max-width: calc(100% - 2 * (var(--target) + var(--rule-w))); /* leaves the zoom column and the locate button free */
    background: var(--color-paper);
  }
  @media (max-width: 35.99rem) /* 576 px: the status line is at the top (see StatusLine.svelte) */ {
    .search {
      top: var(--target);
      max-height: calc(100dvh - 3 * var(--target));
    }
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
  .opener {
    color: var(--color-ink);
  }
  @media (hover: hover) {
    button:hover {
      background: var(--color-paper-2);
    }
  }
  button:active {
    background: var(--color-rule);
  }
  button:focus-visible,
  input:focus-visible {
    outline: var(--ring-w) solid var(--color-focus);
    outline-offset: calc(-1 * var(--ring-w));
  }

  .bar {
    flex: none;
    display: flex;
  }
  input {
    flex: 1;
    min-width: 0;
    box-sizing: border-box;
    height: var(--target);
    padding: 0 var(--space-3);
    background: transparent;
    border: 0;
    border-radius: var(--radius);
    color: var(--color-ink);
    font: inherit;
    font-size: max(1rem, var(--text-sm)); /* under 16 px iOS zooms the page when the field takes focus */
  }
  input::placeholder {
    color: var(--color-muted);
    opacity: 1;
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    border-top: var(--rule-w) solid var(--color-rule);
  }
  li {
    display: flex;
    align-items: stretch;
  }
  li + li {
    border-top: var(--rule-w) solid var(--color-rule);
  }
  li.active {
    background: var(--color-paper-2);
  }
  .opt {
    flex: 1;
    min-width: 0;
    box-sizing: border-box;
    min-height: var(--target);
    padding: var(--space-2) var(--space-3);
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
    cursor: pointer;
  }
  .name {
    overflow-wrap: anywhere;
  }
  li.active .name {
    font-weight: var(--weight-medium);
  }
  .modes {
    color: var(--color-muted);
    font-size: var(--text-xs);
  }
  .route {
    flex: none;
    height: auto;
    min-height: var(--target);
    border-left: var(--rule-w) solid var(--color-rule);
  }

  .note {
    margin: 0;
    padding: var(--space-3);
    border-top: var(--rule-w) solid var(--color-rule);
    color: var(--color-ink-2);
    line-height: var(--leading-body);
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    border: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
