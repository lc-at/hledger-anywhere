// The plugin host, built the way every check that runs a plugin needs one.
//
// The app builds this object in Rust: `App::host` in src/app.rs puts the nine methods the app
// answers on it, the loader adds `name`, `signal`, `on` and `window` in assets/js/plugins.js,
// and docs/plugins.md writes them all down as one table. A check has no app and no loader, so
// this module is that same host, with only what genuinely varies behind it:
//
//   * the backend: where the files are and what writing one means. A map in memory, files on
//     disk with their stamps, a check's own `/live/*` server. It answers `files()`,
//     `read(path)`, `save(path, contents)` and `refresh()`.
//   * `hledger`: what runs a command. What a fixture prints, the shipped engine, a POST.
//   * `say`, `colors` and `window`: where the words, the theme and the page's html go.
//   * `setting` and `remember`: given by a check that keeps a store of its own, and left out
//     by one that does not, because an empty store is the app's own answer for a plugin that
//     has remembered nothing.
//
// Everything else is the contract, in one place. `scripts/check-host-contract.mjs` reads this
// file, `App::host` and the table in docs/plugins.md, and fails if the three name different
// methods, count their arguments differently, or answer differently than the table says.
//
// The shapes are the ones docs/plugins.md promises. `read` answers with the text itself
// rather than a promise of it, since the plan is worked out synchronously. `save` answers
// `{ok}` or `{error}` and never rejects, because a refusal is an answer; a backend refuses a
// file that changed under it rather than throwing, as the app's own save does. `refresh`
// answers `{changed, missing}`, with `error` beside them when something was refused. The one
// way a check makes `save` reject is by standing in for an app that has gone away
// (`window.__throw`), which is what a plugin sees when the app is gone and the bridge it
// asked gets no answer.

/** Every window a plugin opened through any host here, oldest first, as its page would find it. */
export const windows = [];

/** The listeners of each host, for `tell`. */
const listeners = new WeakMap();

/** Have a host's plugin told of an event, as the app does: `files`, or `theme`. */
export function tell(host, event) {
  for (const handler of [...listeners.get(host)[event]]) handler();
}

/**
 * A window as the loader hands it out, over a check's own `write` and `close`. `served` is what
 * the plugin answers its page with, `connect()` is what the page gets, `sent` is what it was
 * told, and `shut()` is the person closing it.
 */
function linked(view) {
  const heard = new Map();
  const closing = new Set();
  const entry = {
    served: {},
    sent: [],
    connect: () => ({ ...entry.served, on: (event, handler) => heard.set(event, [...(heard.get(event) || []), handler]) }),
    shut: () => { for (const handler of [...closing]) handler(); },
  };
  windows.push(entry);
  return {
    ...view,
    serve: (functions) => { entry.served = { ...functions }; },
    send: (event, value) => {
      entry.sent.push([event, value]);
      for (const handler of heard.get(event) || []) handler(value);
    },
    on: (event, handler) => {
      closing.add(handler);
      return () => { closing.delete(handler); };
    },
  };
}

const quote = (word) => (/^$|[\s"'\\]/.test(word) ? `"${word.replace(/[\\"]/g, '\\$&')}"` : word);

/**
 * The host a plugin is handed, from the parts that vary: the backend's four methods,
 * `hledger`, and the sinks a check has words for.
 *
 * `backend` and `hledger` are called as they are written here, with the host's own state
 * closed over where a check needs it: a check that makes the host refuse a write or stop
 * answering does it from inside its backend, the way the app's closures hold the app.
 */
export function makeHost({ name, colors, say, setting, remember, window: open, backend, hledger, signal = new AbortController().signal }) {
  // What this plugin remembered, for a check that keeps no store of its own.
  const kept = {};
  const told = { files: new Set(), theme: new Set() };
  const host = {
    // These four are the loader's half in the app (`hostFor` in assets/js/plugins.js). There is
    // no loader here, so they are built with the rest.
    name,
    signal,
    on: (event, handler) => {
      told[event].add(handler);
      return () => { told[event].delete(handler); };
    },
    window: (title) => {
      const view = open(title);
      return view && linked(view);
    },
    colors,
    say,
    setting: setting || ((key) => (key in kept ? kept[key] : null)),
    remember: remember || ((key, value) => { kept[key] = String(value); }),
    files: () => backend.files(),
    read: (path) => backend.read(path),
    save: async (path, contents) => {
      const answer = (await backend.save(path, contents)) || {};
      if (answer.error) return answer;
      tell(host, 'files');
      return { ...answer, ok: true };
    },
    refresh: async () => {
      const report = (await backend.refresh()) || {};
      const answer = { changed: report.changed || [], missing: report.missing || [] };
      if (report.error) answer.error = report.error;
      if (answer.changed.length) tell(host, 'files');
      return answer;
    },
    hledger: (command) => hledger(Array.isArray(command) ? command.map((word) => quote(String(word))).join(' ') : command),
  };
  listeners.set(host, told);
  return host;
}
