#!/usr/bin/env node
//
// The plugin system in the built app: the copy a repository runs from, Ctrl+C, and windows that
// hear about the files. scripts/check-example-plugin.mjs checks the loader's own logic with a
// browser stood in for; what is here needs the real cache, service worker, pop-ups and engine.
//
// Usage: CHROME=<path> node scripts/check-plugins.mjs [words from a scenario's name ...]
// Needs: trunk build --release

import { readFile } from 'node:fs/promises';

import { until } from './browser.mjs';
import { runScenarios } from './scenarios.mjs';

const starter = (name) => readFile(new URL(`../docs/starter/${name}`, import.meta.url), 'utf8');

const REPOSITORY = '/far/plugins.json';
const manifest = (summary, files = ['./said.js']) => JSON.stringify({
  manifest: 1,
  name: 'far',
  plugins: [{ name: 'probe', summary, module: './probe.js' }],
  files,
});
const PROBE = `import { said } from './said.js';
export default { async run(args, host) {
  if (args === 'stuck') await new Promise(() => {});
  if (args === 'late') { await new Promise((resolve) => setTimeout(resolve, 1500)); host.say('probe: too late'); return; }
  host.say('probe: ' + said);
} };`;

/** A folder the page can open, and the windows it opens within reach. */
const PREPARE = `(() => {
  window.__popups = [];
  const open = window.open.bind(window);
  window.open = (...given) => { const popup = open(...given); window.__popups.push(popup); return popup; };
  const folder = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('books', { create: true });
  window.showDirectoryPicker = folder;
  window.__write = async (text) => {
    const stream = await (await (await folder()).getFileHandle('hledger.journal', { create: true })).createWritable();
    await stream.write(text);
    await stream.close();
    return true;
  };
})()`;

const JOURNAL = `2026-01-05 Shop
    expenses:food    10.00 EUR
    assets:bank

2026-02-05 Shop
    expenses:food    20.00 EUR
    assets:bank
`;

/** What an expression says in the newest window, once it says something true. */
const inWindow = async (tab, what, expression) => {
  let value;
  await until(what, async () => {
    value = await tab.eval(`(() => { const page = window.__popups.at(-1); try { return page.eval(${JSON.stringify(expression)}); } catch { return null; } })()`);
    return Boolean(value);
  }, { timeoutMs: 20000 });
  return value;
};

await runScenarios([
  {
    name: 'a repository runs from its copy',
    async run({ tab, check, site }) {
      site.answers.set(REPOSITORY, manifest('says a word'));
      site.answers.set('/far/probe.js', PROBE);
      site.answers.set('/far/said.js', "export const said = 'one';");
      await tab.command(`plugins add ${REPOSITORY}`, 'Read 1 plugin from');
      await tab.command('probe', 'probe: one');
      check(true, 'a plugin runs, with the files it loads');

      site.answers.set('/far/said.js', "export const said = 'two';");
      await tab.reload();
      await tab.booted();
      await tab.command('probe', 'probe: one');
      check(!(await tab.rows()).join('\n').includes('probe: two'), 'code that changed where it came from is not what runs');

      await tab.command('plugins update', 'said.js.');
      const said = (await tab.rows()).join(' ');
      check(/has changed: said\.js\./.test(said), 'plugins update names what changed', said.slice(-300));
      await tab.command('probe', 'probe: one');
      check(true, 'and takes nothing by itself');
      await tab.command(`plugins update ${REPOSITORY}`, 'Took the new version of');
      await tab.command('probe', 'probe: two');
      check(true, 'until it is asked to, and then without a reload');

      // `booted` counts the banners in view, so what is above them has to be gone.
      await tab.keys('clear\r');
      await until('the screen to be cleared', async () => (await tab.rows()).length <= 2);
      await site.stop();
      await tab.reload();
      await tab.booted();
      await tab.command('probe', 'probe: two');
      check(true, 'and it runs with no network');
    },
  },
  {
    name: 'a repository that leaves a file out',
    async run({ tab, check, site }) {
      site.answers.set(REPOSITORY, manifest('says a word', []));
      site.answers.set('/far/probe.js', PROBE);
      await tab.command(`plugins add ${REPOSITORY}`, 'Read 1 plugin from');
      await tab.keys('probe\r');
      // Where the message is wrapped depends on how long this server's address is.
      await until('the reason', async () => (await tab.rows()).map((row) => row.trim()).join(' ').includes('has to be listed under "files"'), { timeoutMs: 20000 });
      check(true, 'is told where the file has to be listed');
      site.answers.set('/new/plugins.json', JSON.stringify({ manifest: 2, plugins: [] }));
      await tab.command('plugins add /new/plugins.json', 'version 2');
      check(true, 'and a manifest of a later version is refused by its number');
    },
  },
  {
    name: 'Ctrl+C on a plugin',
    async run({ tab, check, site }) {
      site.answers.set(REPOSITORY, manifest('says a word'));
      site.answers.set('/far/probe.js', PROBE);
      site.answers.set('/far/said.js', "export const said = 'one';");
      await tab.command(`plugins add ${REPOSITORY}`, 'Read 1 plugin from');
      for (const how of ['stuck', 'late']) {
        await tab.keys(`probe ${how}\r`);
        await new Promise((resolve) => setTimeout(resolve, 700));
        const before = (await tab.rows()).at(-1);
        await tab.keys('\x03');
        await until(`the prompt after probe ${how}`, async () => (await tab.rows()).at(-1).trimEnd().endsWith('»'), { timeoutMs: 5000 });
        check(!before.trimEnd().endsWith('»'), `one that is ${how} gives the prompt back`, before);
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
      check(!(await tab.rows()).join('\n').includes('too late'), 'and what it says afterwards is not printed');
      await tab.command('probe', 'probe: one');
      check(true, 'and the next one runs');
    },
  },
  {
    name: 'a chart keeps up with the journal',
    async run({ tab, check }) {
      await tab.eval(`__write(${JSON.stringify(JOURNAL)})`);
      await tab.command('open', 'This folder is editable');
      await tab.command('chart --total line -p 2026-01..2026-03', 'in a new window');
      await inWindow(tab, 'the chart to be drawn', "document.querySelectorAll('#chart path.line').length === 3");
      check((await inWindow(tab, 'its table', "document.getElementById('table').textContent")).includes('2026-02'), 'a chart opens, with its total');
      await tab.eval(`__write(${JSON.stringify(`${JOURNAL}\n2026-02-20 Rent\n    expenses:rent    500.00 EUR\n    assets:bank\n`)})`);
      await inWindow(tab, 'the chart to be drawn again', "[...document.querySelectorAll('#legend li')].some((item) => item.textContent === 'expenses:rent')");
      check(true, 'and is drawn again when another program changes the file');
      await tab.command('theme gruvbox-light', '»');
      await inWindow(tab, 'the new colours', "getComputedStyle(document.body).backgroundColor === 'rgb(251, 241, 199)'");
      check(true, 'and in the new colours when the theme changes');
    },
  },
  {
    name: 'reconcile lists the accounts',
    async run({ tab, check }) {
      await tab.eval(`__write(${JSON.stringify(JOURNAL)})`);
      await tab.command('open', 'This folder is editable');
      await tab.command('reconcile', '1 of 1 accounts have lines not cleared');
      await inWindow(tab, 'the list', "document.querySelector('button[data-account=\"assets:bank\"]') && 1");
      await tab.eval(`__write(${JSON.stringify(JOURNAL.replaceAll('    assets:bank', '    * assets:bank'))})`);
      await inWindow(tab, 'the list to follow the file', "document.querySelector('#rows tr.done') && 1");
      check(true, 'and the list follows the file');
      await tab.command('theme gruvbox-light', '»');
      await inWindow(tab, 'the new colours', "getComputedStyle(document.body).backgroundColor === 'rgb(251, 241, 199)'");
      await inWindow(tab, 'the click', "(document.querySelector('button[data-account=\"assets:bank\"]').click(), 1)");
      await inWindow(tab, 'the account', "document.querySelectorAll('#rows tr[data-id]').length + document.querySelectorAll('#hidden button').length");
      check(true, 'one that is picked opens in the same window');
      await inWindow(tab, 'the way back', "(document.getElementById('accounts-link').click(), 1)");
      await inWindow(tab, 'the list again', "document.querySelector('button[data-account]') && 1");
      check((await tab.eval('window.__popups.length')) === 1, 'and leads back to the list');
    },
  },
  {
    name: 'the starter plugin',
    async run({ tab, check, site }) {
      site.answers.set('/starter/plugins.json', await starter('plugins.json'));
      site.answers.set('/starter/top.js', await starter('top.js'));
      await tab.eval(`__write(${JSON.stringify(JOURNAL)})`);
      await tab.command('open', 'This folder is editable');
      await tab.command('plugins add /starter/plugins.json', 'Read 1 plugin from');
      await tab.command('top type:x', 'top: opened in a new window.');
      const listed = await inWindow(tab, 'its accounts', "document.getElementById('accounts').textContent");
      check(listed === 'expenses:food30.00 EUR', 'lists the largest accounts', listed);
      await inWindow(tab, 'a click', "(document.querySelector('button').click(), 1)");
      const postings = await inWindow(tab, 'the postings', "document.getElementById('postings').textContent");
      check(/2026-02-05/.test(postings), 'and an account\'s postings when it is clicked', postings);
      await tab.eval(`__write(${JSON.stringify(JOURNAL.replace('20.00', '25.00'))})`);
      await inWindow(tab, 'the new balance', "document.getElementById('accounts').textContent.includes('35.00')");
      check(true, 'and keeps up with the journal');
    },
  },
], { prepare: PREPARE, extraArgs: ['--disable-popup-blocking'] });
