#!/usr/bin/env node
//
// What does a visit cost, and does the one after it need a network?
//
// Three promises: the prompt does not wait for the engine, a first visit downloads the
// engine once, and after that visit the app works with the server gone. scripts/
// check-plugin-freshness.mjs covers the service worker's other half, that a changed file
// wins over the cached one, against a page of its own.
//
// Usage: node scripts/check-visits.mjs
// Needs dist/ (`trunk build`) and Chrome, found the way scripts/browser.mjs finds it.

import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { until } from './browser.mjs';
import { DIST, runScenarios } from './scenarios.mjs';

const ENGINE = '/wasm/hledger.wasm';

/** Shipped, but never asked for by the app. */
const UNUSED = /^\/sw\.js$|\/(LICENSE|README\.md|\.gitkeep|\.nojekyll)$|^\/CNAME$/;

const CACHED = `(async () => {
  const paths = [];
  for (const name of await caches.keys()) {
    for (const request of await (await caches.open(name)).keys()) paths.push(new URL(request.url).pathname);
  }
  return paths;
})()`;

await runScenarios([
  {
    name: 'a prompt before the engine',
    boots: false,
    async run({ tab, check, site }) {
      site.slow.set(ENGINE, 6000);
      const started = Date.now();
      await tab.navigate(site.url);
      await tab.booted();
      await tab.command('demo', 'Loaded the sample journal');
      const ready = Date.now() - started;
      check(ready < 6000, 'the prompt is there and answers while the engine is still on its way', `${ready} ms`);
      await tab.command('balance', 'income:salary');
      check(Date.now() - started >= 6000, 'and the first report waits for the engine, not the other way round');
      const downloads = site.asked.filter((url) => url.startsWith(ENGINE));
      check(downloads.length === 1, 'the engine is downloaded once', downloads.join(' '));
    },
  },
  {
    name: 'the visit after the first, without a network',
    async run({ tab, check, site }) {
      const files = (await readdir(DIST, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => `/${relative(DIST, join(entry.parentPath, entry.name))}`)
        .filter((path) => !UNUSED.test(path));
      let missing = files;
      await until('the first visit to be kept', async () => {
        const cached = new Set(await tab.eval(CACHED));
        missing = files.filter((path) => !cached.has(path));
        return missing.length === 0;
      }, { timeoutMs: 20000 }).catch(() => {});
      check(missing.length === 0, 'one visit keeps every file the app can ask for', missing.join(' '));
      const downloads = site.asked.filter((url) => url.startsWith(ENGINE));
      check(downloads.length === 1, 'keeping the engine is not a second download', downloads.join(' '));

      await site.stop();
      await tab.reload();
      await tab.booted();
      await tab.command('demo', 'Loaded the sample journal');
      await tab.command('balance', 'income:salary');
      check(true, 'with the server gone, the app starts and hledger runs');
      await tab.command('chart bar expenses', 'in a new window');
      check(true, 'and so do the bundled plugins');
    },
  },
], { extraArgs: ['--disable-popup-blocking'] });
