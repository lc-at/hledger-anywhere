/**
 * What every bundled plugin's window needs, once: escaping, the theme's colours, the page shown
 * while a window waits, and the two ends of the link between a window and its plugin.
 *
 * The chart and edit plugins each open a window of their own. They used to carry a copy of all
 * of this each, and five copies of `escape` had already started to differ in how they were
 * written.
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

/**
 * The window before there is anything to show, and when something went wrong.
 *
 * The same heading and the same dimmed line in every plugin's window, so a chart that is still
 * reading hledger and an editor that is still opening a file look like one app.
 */
export function shell(colors, title, message) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>hledger: ${escape(title)}</title></head>
<body style="margin:0;background:${colors.background};color:${colors.foreground};
  font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif">
<main style="max-width:960px;margin:0 auto;padding:24px">
  <h1 style="font-size:18px;font-weight:600;margin:0 0 4px">${escape(title)}</h1>
  <p style="color:${colors.dim};margin:0">${escape(message)}</p>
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
