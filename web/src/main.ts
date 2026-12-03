import { mount } from 'svelte';
import '@fontsource-variable/archivo/wght.css';
import './app.css';
import App from './App.svelte';
import { registerWorker } from './sw/register';

export default mount(App, { target: document.getElementById('app')! });

registerWorker(import.meta.env.PROD, navigator, window);
