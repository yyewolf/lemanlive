import { mount } from 'svelte';
import '@fontsource-variable/archivo/wght.css';
import './app.css';
import App from './App.svelte';

export default mount(App, { target: document.getElementById('app')! });
