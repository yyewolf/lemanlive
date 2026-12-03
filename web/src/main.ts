import { mount } from 'svelte';
import '@fontsource-variable/archivo/wght.css';
import './app.css';
import App from './App.svelte';

export default mount(App, { target: document.getElementById('app')! });

// Production only: in dev the worker would cache the very files Vite is hot-replacing.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('service worker not registered', err));
  });
}
