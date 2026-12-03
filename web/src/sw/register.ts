type Nav = { serviceWorker?: { register(url: string): Promise<unknown> } };
type Win = { addEventListener(type: 'load', fn: () => void): void };

/** Registers the worker on `load`, in production builds only; a browser without workers, or a refusal, leaves the app as it was. */
export function registerWorker(prod: boolean, nav: Nav, win: Win, warn: (msg: string, err: unknown) => void = console.warn): void {
  if (!prod) return; // in dev the worker would cache the very files Vite is hot-replacing
  try {
    if (!nav.serviceWorker) return;
    const sw = nav.serviceWorker;
    win.addEventListener('load', () => {
      sw.register('/sw.js').catch((err) => warn('service worker not registered', err));
    });
  } catch (err) {
    warn('service worker not registered', err);
  }
}
