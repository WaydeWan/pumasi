// Loaded before app.js on the public page: the page's requests go to the player instead of a server.
import { YOUTUBE_ID } from './config.js';
import { Player, RPC } from './player.js';

const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const network = window.fetch.bind(window);
const loading = network('./recording.json').then((answer) => {
  if (!answer.ok) throw new Error(answer.statusText);
  return answer.json();
}).then((recording) => {
  document.querySelector('#recorded').textContent = `${recording.made} · ${recording.model} · ${recording.commit}`;
  return new Player(recording, { hurry: calm ? 2 : 1 });
});
loading.catch(() => {
  const lost = document.querySelector('#lost');
  lost.textContent = 'The recording could not be loaded. Please reload the page.';
  lost.hidden = false;
});

window.fetch = async (input, init = {}) => {
  const path = String(input);
  if (!path.startsWith('/api/') && path !== RPC) return network(input, init);
  const player = await loading;
  const { status, body } = await player.request(init.method ?? 'GET', path, init.body ? JSON.parse(init.body) : {});
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
};

window.EventSource = class {
  constructor() {
    loading.then((player) => {
      player.listen((event) => this.onmessage?.({ data: JSON.stringify(event) }));
      this.onopen?.();
    }, () => {});
  }
};

if (/^[\w-]{6,20}$/.test(YOUTUBE_ID)) {
  const frame = document.createElement('iframe');
  frame.src = `https://www.youtube-nocookie.com/embed/${YOUTUBE_ID}`;
  frame.title = 'Pumasi';
  frame.loading = 'lazy';
  frame.allow = 'fullscreen; picture-in-picture';
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  const place = document.querySelector('#video');
  place.append(frame);
  place.hidden = false;
}
