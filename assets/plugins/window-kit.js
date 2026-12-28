/**
 * What every bundled plugin's window needs, once: escaping, the theme's colours, the page shown
 * while a window waits, and the two ends of the link between a window and its plugin.
 *
 * The look is here too, so the chart, reconcile and edit windows are one app: what a button,
 * a message or a key looks like is decided in `look` and nowhere else.
 */

/** The app's built-in theme, for a window whose page was written without colours of its own. */
export const FALLBACK_COLORS = {
  background: '#000000',
  foreground: '#d8d8d8',
  cursor: '#ff9f1c',
  accent: '#ff9f1c',
  dim: '#8a8a8a',
};

/** The colours of the theme in use, read on each call so a window matches the terminal now. */
export function colorsOf(host) {
  return host.colors();
}

/** Text made safe to put inside HTML, an attribute included. */
export function escape(text) {
  return String(text).replace(/[&<>"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
  }[character]));
}

/** Whether a hex colour is light, by the same measure the app's Rust side uses. */
export function isLight(css) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(css).trim());
  if (!match) return false;
  const value = parseInt(match[1], 16);
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255];
  return (299 * r + 587 * g + 114 * b) / 1000 >= 128;
}

/** `other` mixed into `css`, `percent` of the way. */
export function mix(css, other, percent) {
  const read = (value) => {
    const match = /^#?([0-9a-f]{6})$/i.exec(String(value).trim());
    if (!match) return [0, 0, 0];
    const number = parseInt(match[1], 16);
    return [(number >> 16) & 255, (number >> 8) & 255, number & 255];
  };
  const mine = read(css);
  const theirs = read(other);
  return `#${mine
    .map((channel, index) => Math.round((channel * (100 - percent) + theirs[index] * percent) / 100))
    .map((channel) => channel.toString(16).padStart(2, '0'))
    .join('')}`;
}

/** Of the page's two ends, the one that reads best on `css`. */
export function readableOn(css, colors) {
  const light = (value) => {
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(String(value).trim().slice(at, at + 2), 16) / 255)
      .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (one, other) => (Math.max(light(one), light(other)) + 0.05) / (Math.min(light(one), light(other)) + 0.05);
  return contrast(css, colors.background) >= contrast(css, colors.foreground) ? colors.background : colors.foreground;
}

/**
 * The look every plugin window shares: the theme as CSS variables, and the parts drawn with
 * them. A theme has five colours, so the surfaces, the lines and the two verdicts are mixed
 * from those.
 */
export function look(colors) {
  const { background, foreground, accent, dim } = colors;
  return `  :root { color-scheme: ${isLight(background) ? 'light' : 'dark'};
    --bg:${background}; --fg:${foreground}; --accent:${accent}; --dim:${dim}; --on-accent:${readableOn(accent, colors)};
    --soft:${mix(background, dim, 9)}; --raised:${mix(background, dim, 18)}; --pressed:${mix(background, dim, 30)};
    --line:${mix(background, dim, 26)}; --edge:${mix(background, dim, 48)}; --glow:${mix(background, accent, 14)};
    --good:${mix(foreground, '#2f9e44', 60)}; --bad:${mix(foreground, '#e5383b', 62)};
    --sans:system-ui,-apple-system,'Segoe UI',Roboto,'Noto Sans',sans-serif;
    --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace; }
  html { scrollbar-color:var(--edge) var(--bg); }
  *, *::before, *::after { box-sizing:border-box; }
  [hidden] { display:none !important; }
  body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.5 var(--sans); -webkit-text-size-adjust:100%; }
  ::selection { background:var(--accent); color:var(--on-accent); }
  h1 { font-size:20px; line-height:1.3; font-weight:650; letter-spacing:-.01em; margin:0; overflow-wrap:anywhere; }
  p { margin:0; }
  code, kbd { font-family:var(--mono); }
  :focus-visible { outline:2px solid var(--accent); outline-offset:2px; }

  button { font:inherit; font-size:13px; line-height:20px; color:var(--fg); background:var(--soft); border:1px solid var(--edge);
    border-radius:7px; padding:5px 12px; cursor:pointer; white-space:nowrap;
    transition:background-color .12s, border-color .12s, color .12s; }
  button:hover:not(:disabled) { background:var(--raised); }
  button:active:not(:disabled) { background:var(--pressed); }
  button:disabled { color:var(--dim); border-color:var(--line); background:none; cursor:not-allowed; }
  button.primary { background:var(--accent); border-color:var(--accent); color:var(--on-accent); font-weight:600; }
  button.primary:hover:not(:disabled), button.primary:active:not(:disabled) { background:${mix(accent, foreground, 16)}; border-color:${mix(accent, foreground, 16)}; }
  button.primary:disabled { background:var(--raised); border-color:var(--raised); color:var(--dim); }
  button.quiet { background:none; border-color:transparent; color:var(--dim); padding:5px 8px; }
  button.quiet:hover:not(:disabled) { background:var(--raised); color:var(--fg); }
  button.link { background:none; border:none; border-radius:3px; padding:0; color:var(--fg); text-decoration:underline;
    text-decoration-color:var(--dim); text-underline-offset:3px; }
  button.link:hover:not(:disabled) { background:none; text-decoration-color:var(--fg); }

  input, select, textarea { font:inherit; color:var(--fg); background:var(--soft); border:1px solid var(--edge); border-radius:7px; padding:5px 9px; }
  input:not([type=checkbox]), select { height:32px; min-width:0; }
  input:hover:not(:disabled), select:hover { border-color:var(--dim); }
  input:focus-visible, select:focus-visible, textarea:focus-visible { outline-offset:-1px; border-color:var(--accent); }
  input:disabled { opacity:.5; }
  input[type=checkbox] { width:16px; height:16px; margin:0; accent-color:var(--accent); }
  ::placeholder { color:var(--dim); opacity:1; }
  .field { display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--dim); min-width:0; }
  .field input { font-size:14px; }

  table { border-collapse:collapse; width:100%; font-size:13px; }
  th { text-align:left; font-weight:500; font-size:12px; color:var(--dim); border-bottom:1px solid var(--edge); padding:6px 8px; vertical-align:bottom; }
  td { padding:6px 8px; border-bottom:1px solid var(--line); }
  th.n, td.n { text-align:right; font-variant-numeric:tabular-nums; }

  a.back, button.back { display:inline-block; font-size:13px; line-height:20px; color:var(--dim); text-decoration:none; background:none; border:none; padding:0; border-radius:4px; }
  a.back:hover, button.back:hover:not(:disabled) { color:var(--fg); background:none; }
  .sub { color:var(--dim); margin-top:3px; font-size:13px; }
  .notice { font-size:13px; padding:8px 12px; border-radius:8px; background:var(--soft); border:1px solid var(--line); border-left:3px solid var(--accent); overflow-wrap:anywhere; }
  .notice.bad { border-left-color:var(--bad); }
  .toast { position:fixed; left:50%; bottom:18px; transform:translateX(-50%); z-index:20; width:max-content; max-width:min(720px, calc(100vw - 32px));
    font-size:13px; padding:8px 14px; border-radius:10px; background:var(--raised); border:1px solid var(--edge);
    box-shadow:0 6px 24px rgba(0,0,0,.28); overflow-wrap:anywhere; }
  .toast:empty { visibility:hidden; }
  .toast.error { border-color:var(--bad); }
  .busy::before { content:''; display:inline-block; width:12px; height:12px; margin-right:8px; border-radius:50%; vertical-align:-2px;
    border:2px solid var(--edge); border-top-color:var(--accent); animation:turn .8s linear infinite; }
  @keyframes turn { to { transform:rotate(1turn); } }
  .keys { display:flex; flex-wrap:wrap; gap:6px 14px; color:var(--dim); font-size:12px; }
  .keys .key { white-space:nowrap; }
  kbd { display:inline-block; min-width:20px; padding:0 5px; font-size:11px; line-height:18px; text-align:center; color:var(--fg);
    background:var(--soft); border:1px solid var(--edge); border-radius:4px; }
  /* A device without a keyboard has no use for the keys. */
  @media (hover:none) and (pointer:coarse) { .keys .key { display:none; } button { min-height:36px; } }
  @media (max-width:560px) { input, select, textarea { font-size:16px !important; } }
  @media (prefers-reduced-motion:reduce) { *, *::before { transition:none !important; } .busy::before { animation-duration:3s; } }
`;
}

/**
 * Make a row of controls one stop for Tab, with the arrows moving along it, so what comes after
 * the row is one press away and not one per control. Returns what to call when the row has
 * been written again.
 */
export function oneStop(row) {
  const controls = () => [...row.querySelectorAll('button:not([hidden]), a[href]')];
  const settle = (chosen = controls()[0]) => {
    for (const control of controls()) control.tabIndex = control === chosen ? 0 : -1;
  };
  row.addEventListener('focusin', (event) => settle(event.target.closest('button, a[href]')));
  row.addEventListener('keydown', (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const all = controls();
    const next = step && all[all.indexOf(event.target) + step];
    if (!step) return;
    event.preventDefault();
    // The window has a use of its own for the arrows.
    event.stopPropagation();
    if (next) next.focus();
  });
  settle();
  return () => settle();
}

/** Keys and what each does, as a row of small key caps. The text reads as "s save · p print". */
export function keyRow(keys) {
  return keys.map(([key, action], index) => `<span class="key"><kbd>${escape(key)}</kbd> ${escape(action)}</span>${index < keys.length - 1 ? '<span hidden> · </span>' : ''}`).join('');
}

/** The window before there is anything to show, and when something went wrong. */
export function shell(colors, title, message) {
  // A message that ends in an ellipsis is one that something else will replace.
  const busy = message.endsWith('…');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>hledger: ${escape(title)}</title>
<style>
${look(colors)}  main { max-width:1040px; margin:0 auto; padding:24px; }
  p { margin-top:12px; color:var(--dim); white-space:pre-wrap; }
  p.notice { color:var(--fg); }
</style></head>
<body>
<main>
  <h1>${escape(title)}</h1>
  <p class="${busy ? 'busy' : 'notice'}" role="status">${escape(message)}</p>
</main>
</body></html>`;
}

/**
 * A file beside the plugins, as an absolute URL.
 *
 * A window is a `blob:` document, so a relative path in it would resolve against nothing, and a
 * repository may live anywhere: everything a window needs travels with the plugins.
 */
export function beside(name) {
  return new URL(`./${name}`, import.meta.url).href;
}

/**
 * Keep a window told of what changed in the app for as long as it is open: `theme` with the new
 * colours, and `files` when `changed.files` is given, which is called first.
 */
export function follow(host, view, changed = {}) {
  const stops = [host.on('theme', () => view.send('theme', host.colors()))];
  // Listening to the files has the folder looked at every other second, so only when asked.
  if (changed.files) {
    stops.push(host.on('files', () => {
      changed.files();
      view.send('files');
    }));
  }
  view.on('close', () => { for (const stop of stops) stop(); });
}

/**
 * The window's side of its plugin: what `view.serve` was given, and `on(event, handler)`. Null
 * when the app was closed or reloaded, and in a window that was opened by nothing.
 */
export function connection() {
  try {
    return window.opener.hledgerPlugins.connect(window) || null;
  } catch {
    return null;
  }
}
