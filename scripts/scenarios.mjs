// Browser checks written as scenarios: each gets the built app in a browser context of its
// own, because the folder, the cache, the settings and the service worker are all the
// browser's, and what one scenario leaves there is not the next one's business.

import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findChrome, launch, until } from './browser.mjs';
import { serve, Tab } from './check-app.mjs';

export const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

/**
 * The built app over HTTP: what was `asked` for, in order, paths kept `slow` by some
 * milliseconds, and JSON to give for paths the build does not have.
 */
async function site() {
  const inner = await serve(DIST);
  const asked = [];
  const slow = new Map();
  const answers = new Map();
  const server = createServer((request, response) => {
    asked.push(request.url);
    const path = request.url.split('?')[0];
    if (answers.has(path)) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(answers.get(path));
      return;
    }
    setTimeout(() => inner.server.emit('request', request, response), slow.get(path) || 0);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = (one) => new Promise((resolve) => { one.close(resolve); one.closeAllConnections(); });
  let open = true;
  const stop = async () => {
    if (!open) return;
    open = false;
    await Promise.all([close(server), close(inner.server)]);
  };
  return { url: `http://127.0.0.1:${server.address().port}/`, asked, slow, answers, stop };
}

class Terminal extends Tab {
  /** Run a command and wait for words that were not on the screen as often before. */
  async command(line, says) {
    const count = async () => (await this.rows()).join('\n').split(says).length;
    const before = await count();
    await this.keys(`${line}\r`);
    await until(`${line} to say ${JSON.stringify(says)}`, async () => (await count()) > before, { timeoutMs: 20000 });
  }

  /** Hand xterm input the way its own keyboard handler does, one chunk per argument. */
  async keys(...chunks) {
    for (const chunk of chunks) {
      await this.eval(`(window.__terminal._core.coreService.triggerDataEvent(${JSON.stringify(chunk)}, true), 1)`);
    }
  }

  /**
   * The rows of the terminal, scrolled away or not, without the blank ones under the last.
   * From xterm's buffer: a tab with a window over it draws nothing.
   */
  async rows() {
    const text = await this.eval(`(() => {
      // A page that has just been reloaded has no terminal yet.
      if (!window.__terminal) return '';
      const buffer = window.__terminal.buffer.active;
      return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row).translateToString(true)).join('\\n');
    })()`);
    return text.trimEnd().split('\n');
  }

  async shows(words, timeoutMs = 20000) {
    await until(`the terminal to show ${JSON.stringify(words)}`, async () => (await this.rows()).join('\n').includes(words), { timeoutMs });
  }
}

/** Keeps the page's own terminal within reach, which nothing in the app publishes. */
const EXPOSE = `(() => {
  let Terminal;
  Object.defineProperty(window, 'Terminal', {
    configurable: true,
    get: () => Terminal,
    set: (value) => { Terminal = class extends value { constructor(options) { super(options); window.__terminal = this; } }; },
  });
})()`;

/**
 * Run each scenario over a page that has booted, unless it takes `{ boots: false }` and
 * navigates for itself. `prepare` is script for the page to run before its own.
 */
export async function runScenarios(scenarios, { prepare = '', extraArgs = [] } = {}) {
  const wanted = process.argv.slice(2);
  let checks = 0;
  let failures = 0;
  const check = (ok, label, detail = '') => {
    checks += 1;
    if (!ok) failures += 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : `  <- ${detail}`}`);
  };

  const launched = await launch(findChrome(), { windowSize: '1000,700', extraArgs });
  try {
    for (const { name, boots = true, run } of scenarios) {
      if (wanted.length && !wanted.some((word) => name.includes(word))) continue;
      const { browserContextId } = await launched.cdp.send('Target.createBrowserContext');
      const cdp = Object.create(launched.cdp, {
        send: { value: (method, params, session) => launched.cdp.send(method, method === 'Target.createTarget' ? { ...params, browserContextId } : params, session) },
      });
      const from = await site();
      let tab;
      try {
        tab = await Terminal.open(cdp, { width: 1000, height: 700 });
        await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `${EXPOSE};${prepare}` });
        if (boots) {
          await tab.navigate(from.url);
          await tab.booted();
        }
        await run({ tab, check, site: from });
      } catch (error) {
        check(false, name, String(error.message || error).split('\n')[0]);
        const shown = await tab?.rows().catch(() => []);
        for (const row of (shown || []).slice(-12)) console.log(`     | ${row}`);
      }
      await launched.cdp.send('Target.disposeBrowserContext', { browserContextId });
      await from.stop();
    }
  } finally {
    const gone = new Promise((resolve) => launched.child.once('close', resolve));
    launched.child.kill('SIGKILL');
    await gone;
    await rm(launched.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) process.exitCode = 1;
}
