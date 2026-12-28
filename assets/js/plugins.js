/**
 * The plugin loader: repositories of runtime plugins, and the API they are given.
 *
 * A repository is a manifest, and a plugin is a module. Nothing here decides what a
 * plugin may be called or what its manifest means: that is the app's business, in Rust,
 * because a manifest is user input. This file fetches text, imports modules, and hands
 * each plugin the host API.
 *
 * `run()` is called with `arguments` renamed to `args`, since `arguments` cannot be a
 * parameter name in a module.
 *
 * A plugin is code running in this page, with the same reach as the page itself. That is
 * what makes it useful, and it is why installing a repository is trusting it.
 */
(() => {
  /** Imported modules, by absolute URL: a repository that is used twice is loaded once. */
  const modules = new Map();

  const absolute = (url) => new URL(url, document.baseURI).href;

  /** Fetch a manifest, and say why if it cannot be had. */
  async function fetchManifest(url) {
    const target = absolute(url);
    try {
      const response = await fetch(target, { cache: 'no-cache' });
      if (!response.ok) {
        return { error: `${target} answered ${response.status}` };
      }
      return { text: await response.text() };
    } catch (error) {
      const reason = error && error.message ? error.message : String(error);
      return { error: `could not fetch ${target}: ${reason}` };
    }
  }

  // ---------------------------------------------------------------- copies of repositories

  /**
   * Where the copies are. sw.js answers for COPIES out of this cache and never out of the
   * network, so a copy runs exactly as it was when it was taken, offline included.
   */
  const COPIES = '/plugin-copies/';
  const CACHE = 'hledger-plugins';

  /** What `look` fetched, by repository, until `keep` stores it or another look replaces it. */
  const seen = new Map();
  /** The copy each repository runs from, by its URL: the copy's own manifest URL. */
  const bases = new Map();

  const indexOf = (url) => `${COPIES}index?of=${encodeURIComponent(absolute(url))}`;

  const digest = async (bytes) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('');

  /** A module served as anything but JavaScript is refused by the browser, and code hosts do that. */
  const typeOf = (name, given) => (/\.m?js$/i.test(name) ? 'text/javascript' : given || 'application/octet-stream');

  /** The names a manifest gives for its files, relative to it: the modules, and what they load. */
  function filesOf(text) {
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch {
      return [];
    }
    if (!manifest || typeof manifest !== 'object') return [];
    const plugins = Array.isArray(manifest.plugins) ? manifest.plugins : [];
    const named = [...plugins.map((plugin) => plugin && plugin.module), ...(Array.isArray(manifest.files) ? manifest.files : [])];
    return [...new Set(named.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim()))];
  }

  async function record(url) {
    const found = await (await caches.open(CACHE)).match(indexOf(url));
    return found ? found.json() : null;
  }

  const relate = (url, entry) => bases.set(absolute(url), absolute(`${COPIES}${entry.id}/${entry.manifest}`));

  /**
   * Fetch a repository as it is now, without running or keeping any of it. Answers with the
   * manifest's text and, when there is a copy already, the files that differ from it.
   */
  async function look(url) {
    const target = absolute(url);
    const fetched = await fetchManifest(url);
    if (fetched.error) return fetched;
    const root = new URL('.', target).href;
    const files = [];
    const encoder = new TextEncoder();
    const manifest = new URL(target).pathname.split('/').pop() || 'plugins.json';
    files.push({ name: manifest, type: 'application/json', bytes: encoder.encode(fetched.text) });
    for (const name of filesOf(fetched.text)) {
      const at = new URL(name, target);
      if (!at.href.startsWith(root)) {
        return { error: `${name} is not beside the manifest, so it cannot be kept with it` };
      }
      try {
        const response = await fetch(at, { cache: 'no-cache' });
        if (!response.ok) return { error: `${at.href} answered ${response.status}` };
        files.push({ name: at.href.slice(root.length), type: typeOf(at.pathname, response.headers.get('content-type')), bytes: new Uint8Array(await response.arrayBuffer()) });
      } catch (error) {
        return { error: `could not fetch ${at.href}: ${error && error.message ? error.message : error}` };
      }
    }
    const digests = {};
    for (const file of files) digests[file.name] = await digest(file.bytes);
    const id = (await digest(encoder.encode(JSON.stringify(Object.entries(digests).sort())))).slice(0, 32);
    seen.set(target, { id, manifest, files, digests });
    const before = await record(url).catch(() => null);
    const names = before ? [...new Set([...Object.keys(before.digests), ...Object.keys(digests)])].sort() : [];
    return { text: fetched.text, known: Boolean(before), changed: names.filter((name) => before.digests[name] !== digests[name]) };
  }

  /** Store what `look` fetched as the copy this repository runs from. */
  async function keep(url) {
    const target = absolute(url);
    const taken = seen.get(target);
    if (!taken) return { error: `${target} has not been read` };
    try {
      const cache = await caches.open(CACHE);
      for (const file of taken.files) {
        await cache.put(`${COPIES}${taken.id}/${file.name}`, new Response(file.bytes, { headers: { 'content-type': file.type } }));
      }
      const entry = { id: taken.id, manifest: taken.manifest, digests: taken.digests };
      // Last, so a copy that could not be stored whole is never one that is used.
      await cache.put(indexOf(url), new Response(JSON.stringify(entry), { headers: { 'content-type': 'application/json' } }));
      relate(url, entry);
      seen.delete(target);
      return {};
    } catch (error) {
      return { error: `this browser would not keep a copy of ${target}: ${error && error.message ? error.message : error}` };
    }
  }

  /** The copy of a repository, if there is one: its manifest's text. */
  async function kept(url) {
    try {
      const entry = await record(url);
      if (!entry) return {};
      const found = await (await caches.open(CACHE)).match(`${COPIES}${entry.id}/${entry.manifest}`);
      if (!found) return {};
      relate(url, entry);
      return { text: await found.text() };
    } catch {
      return {};
    }
  }

  async function forget(url) {
    bases.delete(absolute(url));
    await (await caches.open(CACHE)).delete(indexOf(url));
  }

  /**
   * Delete the files no repository runs from any more. At the start of a visit only: a window
   * opened from a replaced copy may still ask for its files.
   */
  async function prune() {
    const cache = await caches.open(CACHE);
    const requests = await cache.keys();
    const paths = (request) => new URL(request.url).pathname;
    const used = new Set();
    for (const request of requests) {
      if (paths(request) === `${COPIES}index`) used.add((await (await cache.match(request)).json()).id);
    }
    for (const request of requests) {
      const path = paths(request);
      if (path !== `${COPIES}index` && !used.has(path.slice(COPIES.length).split('/')[0])) await cache.delete(request);
    }
  }

  /**
   * Wait until the service worker answers for a copy. It may still be installing on a first
   * visit, and a forced reload starts a page without it, so it is asked to take the page over.
   */
  async function served(base) {
    const workers = navigator.serviceWorker;
    if (!workers) throw new Error('a plugin runs from a copy its service worker serves, and this browser has none here');
    for (let tries = 0; tries < 40; tries += 1) {
      const answer = await fetch(base).catch(() => null);
      if (answer && answer.ok && answer.headers.get('x-plugin-copy')) return;
      const registration = await workers.getRegistration();
      if (registration && registration.active) registration.active.postMessage('claim');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('the copy of this plugin could not be served. Reload the page and try again');
  }

  // ---------------------------------------------------------------- what plugins listen to

  const EVENTS = ['files', 'theme'];
  const listeners = new Map(EVENTS.map((event) => [event, new Set()]));

  const tell = (handlers, ...values) => {
    for (const handler of [...(handlers || [])]) {
      try {
        handler(...values);
      } catch (error) {
        console.error(error);
      }
    }
  };

  /** Told by the app. In a microtask, so a handler finds the app done with what it was doing. */
  function emit(event) {
    queueMicrotask(() => tell(listeners.get(event)));
  }

  function on(event, handler) {
    const handlers = listeners.get(event);
    if (!handlers) throw new Error(`there is no ${event} event; there are ${EVENTS.join(' and ')}`);
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  }

  // ---------------------------------------------------------------- windows

  /** The open windows. A window's proxy is the same object whatever document it shows. */
  const windows = new Map();
  let sweeping = null;
  let refresh = null;
  let looking = false;

  /** `closed` is the only word a browser gives on a window that went away. */
  function sweep() {
    for (const [popup, entry] of windows) {
      if (!popup.closed) continue;
      windows.delete(popup);
      tell(entry.closing);
    }
    if (!windows.size) {
      clearInterval(sweeping);
      sweeping = null;
    }
  }

  /** Read the open folder again, for a plugin that wants to know what another program changed. */
  async function lookAtFolder(popup) {
    if (looking || !refresh || popup.document.visibilityState === 'hidden' || !listeners.get('files').size) return;
    looking = true;
    try {
      await refresh();
    } finally {
      looking = false;
    }
  }

  /**
   * What a page in a plugin's window calls to reach its plugin:
   * `window.opener.hledgerPlugins.connect(window)`. The functions the plugin serves, and
   * `on(event, handler)` for what it sends. Null when the app has been reloaded since.
   */
  function connect(popup) {
    const entry = windows.get(popup);
    if (!entry) return null;
    if (entry.document !== popup.document) {
      entry.document = popup.document;
      entry.heard = new Map();
      // The window's own timer: this page's are slowed to a crawl while it is behind the window.
      popup.setInterval(() => lookAtFolder(popup), 2000);
      popup.addEventListener('focus', () => lookAtFolder(popup));
    }
    return {
      ...entry.served,
      on(event, handler) {
        if (!entry.heard.has(event)) entry.heard.set(event, new Set());
        entry.heard.get(event).add(handler);
      },
    };
  }

  function openWindow(title) {
    const popup = window.open('', '_blank');
    if (!popup) {
      return null;
    }
    popup.document.title = title;
    const entry = { served: {}, heard: new Map(), closing: new Set(), document: null };
    windows.set(popup, entry);
    if (!sweeping) sweeping = setInterval(sweep, 1000);
    let url = null;
    entry.closing.add(() => {
      if (url) URL.revokeObjectURL(url);
    });
    return {
      write(html) {
        // A blob document rather than document.write: the window gets a real document
        // with its own URL, which is what a browser renders predictably, keeps the
        // page's own styles out of it, and leaves the window's history sane.
        if (url) {
          URL.revokeObjectURL(url);
        }
        url = URL.createObjectURL(new Blob([String(html)], { type: 'text/html' }));
        popup.location.replace(url);
      },
      close() {
        popup.close();
      },
      serve(functions) {
        entry.served = { ...functions };
      },
      send(event, value) {
        tell(entry.heard.get(event), value);
      },
      on(event, handler) {
        if (event !== 'close') throw new Error(`a window has no ${event} event; it has close`);
        entry.closing.add(handler);
        return () => { entry.closing.delete(handler); };
      },
    };
  }

  // ---------------------------------------------------------------- running a plugin

  /** A word as it has to be written on a command line for the app to read it back unchanged. */
  const quote = (word) => (/^$|[\s"'\\]/.test(word) ? `"${word.replace(/[\\"]/g, '\\$&')}"` : word);

  /**
   * One run's host: the app's half, and what has to be the browser's.
   *
   * A window is opened by the call itself, before the plugin awaits anything, because a
   * pop-up opened after an await is blocked. That is why it returns a handle to fill in later
   * rather than taking content now.
   *
   * A plugin cannot be killed, so one that was stopped is left with a host that does nothing.
   */
  function hostFor(app, name, signal) {
    const stopped = () => Promise.reject(new Error('stopped'));
    return {
      ...app,
      name,
      signal,
      on,
      say: (text) => { if (!signal.aborted) app.say(text); },
      hledger: (command) => (signal.aborted ? stopped() : app.hledger(Array.isArray(command) ? command.map((word) => quote(String(word))).join(' ') : command)),
      save: (path, contents) => (signal.aborted ? Promise.resolve({ error: 'stopped' }) : app.save(path, contents)),
      window: (title) => (signal.aborted ? null : openWindow(title || name)),
    };
  }

  /** Import a plugin's module, once per URL. */
  async function moduleFor(manifestUrl, modulePath) {
    const copy = bases.get(absolute(manifestUrl));
    const url = new URL(modulePath, copy || absolute(manifestUrl)).href;
    if (!modules.has(url)) {
      if (copy) await served(copy);
      const loading = import(/* webpackIgnore: true */ url).catch((error) => {
        modules.delete(url);
        if (!copy) throw error;
        throw new Error(`${error && error.message ? error.message : error}. A file it loads has to be listed under "files" in ${absolute(manifestUrl)}`);
      });
      modules.set(url, loading);
    }
    return modules.get(url);
  }

  let running = null;

  /** Run one plugin command. Errors come back as text, never as a thrown value. */
  async function run(manifestUrl, modulePath, name, args, app) {
    const controller = new AbortController();
    running = controller;
    refresh = app.refresh;
    const stopped = new Promise((resolve) => {
      controller.signal.addEventListener('abort', () => resolve({ stopped: true }));
    });
    const work = async () => {
      const module = await moduleFor(manifestUrl, modulePath);
      const plugin = module && module.default ? module.default : module;
      if (!plugin || typeof plugin.run !== 'function') {
        return { error: `${name} has no run() to call` };
      }
      if (controller.signal.aborted) return {};
      await plugin.run(String(args == null ? '' : args), hostFor(app, name, controller.signal));
      return {};
    };
    try {
      return await Promise.race([stopped, work()]);
    } catch (error) {
      const reason = error && error.message ? error.message : String(error);
      return { error: `${name} failed: ${reason}` };
    } finally {
      if (running === controller) running = null;
    }
  }

  /** Give the prompt back from a plugin that is still running. */
  function stop() {
    if (running) running.abort();
  }

  window.hledgerPlugins = { fetchManifest, look, keep, kept, forget, prune, run, stop, emit, connect };
})();
