// npm run site: puts the public page together in site/, from web/ (the demo's own page) and replay/ (the recorded run).
// GitHub Pages serves the folder as it is; every path in it is relative.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REPOSITORY } from '../replay/config.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = process.argv[2] ?? `${root}site`;
const i18n = readFileSync(`${root}web/i18n.js`, 'utf8');
const english = (key) => {
  const text = new RegExp(`${key}: \\[\\s*'((?:[^'\\\\]|\\\\.)*)'`).exec(i18n)?.[1];
  if (!text) throw new Error(`no text ${key}`);
  return text.replaceAll("\\'", "'");
};
/** An element in English until the page has chosen its language. */
const said = (tag, key, rest = '') => `<${tag} data-t="${key}"${rest}>${english(key)}</${tag}>`;

const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "connect-src 'self'",
  'frame-src https://www.youtube-nocookie.com', "base-uri 'none'", "form-action 'self'",
].join('; ');

const bar = `<aside class="bar" aria-label="Recording">
      ${said('p', 'replayBar')}
      <nav aria-label="About"><a href="${REPOSITORY}">${said('span', 'replayCode')}</a><a href="#about">${said('span', 'replayAbout')}</a></nav>
    </aside>`;

const about = `<footer class="about" id="about">
      <div>
        <h2>Pumasi <i lang="ko">품앗이</i></h2>
        ${said('p', 'about1', ' class="first"')}
        <div id="video" hidden></div>
        ${said('p', 'about2')}
        <p>${said('span', 'aboutRun')} <code>git clone ${REPOSITORY}.git</code> <code>npm ci</code> <code>npm run demo</code></p>
        <p><a href="${REPOSITORY}">${REPOSITORY.replace('https://', '')}</a></p>
        <p class="small" id="recorded"></p>
      </div>
    </footer>`;

let page = readFileSync(`${root}web/index.html`, 'utf8');
const put = (anchor, text) => {
  if (page.split(anchor).length !== 2) throw new Error(`web/index.html: ${anchor}`);
  page = page.replace(anchor, () => text);
};
put('<meta name="color-scheme" content="light" />', `<meta name="color-scheme" content="light" />
    <meta http-equiv="Content-Security-Policy" content="${CSP}" />
    <meta name="description" content="${english('about1').replaceAll('"', '&quot;')}" />
    <meta name="referrer" content="strict-origin-when-cross-origin" />`);
put('<link rel="stylesheet" href="style.css" />', `<link rel="stylesheet" href="style.css" />
    <link rel="stylesheet" href="site.css" />`);
put('<body>', `<body>
    ${bar}
    <noscript><p>This page needs JavaScript. The code is at ${REPOSITORY}</p></noscript>
    <div class="stage">`);
put('</main>', `</main>
    </div>
    ${about}`);
put('<script type="module" src="app.js"></script>', `<script type="module" src="replay.js"></script>
    <script type="module" src="app.js"></script>`);

mkdirSync(out, { recursive: true });
for (const name of ['app.js', 'i18n.js', 'map.js', 'verify.js', 'style.css', 'logo.svg']) cpSync(`${root}web/${name}`, `${out}/${name}`);
for (const name of ['replay.js', 'player.js', 'config.js', 'site.css', 'recording.json']) cpSync(`${root}replay/${name}`, `${out}/${name}`);
writeFileSync(`${out}/index.html`, page);
writeFileSync(`${out}/.nojekyll`, '');
console.log(`site: ${out}`);
