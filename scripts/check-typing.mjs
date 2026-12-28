#!/usr/bin/env node
//
// Does the terminal do what was typed, whenever it was typed?
//
// The rules are plain Rust and `cargo test` has them; this is the part it cannot see, the
// real xterm wrapping the line, the real engine being busy, and the worker that is thrown
// away by a Ctrl+C.
//
// Usage: node scripts/check-typing.mjs [words from a scenario's name]
// Needs dist/ (`trunk build`) and Chrome, found the way scripts/browser.mjs finds it.

import { until } from './browser.mjs';
import { runScenarios } from './scenarios.mjs';

const LEFT = '\u001b[D';
const BACKSPACE = '\u007f';
const INTERRUPT = '\u0003';

const typed = (text) => [...text];

await runScenarios([
  {
    name: 'a line longer than the screen',
    async run({ tab, check }) {
      const before = (await tab.rows()).length;
      const line = `balance ${'abcdefghij'.repeat(30)}`;
      await tab.keys(...typed(line));
      const columns = await tab.eval('__terminal.cols');
      const prompt = 'no journal » ';
      const rows = await tab.rows();
      check(rows.slice(before - 1).join('') === `${prompt}${line}` && rows.length === before - 1 + Math.ceil((prompt.length + line.length) / columns),
        'it wraps, and takes only the rows it needs', `${rows.length - before} more rows`);

      await tab.keys(...typed('x'.repeat(5)).map(() => LEFT), '!');
      check((await tab.rows()).slice(before - 1).join('') === `${prompt}${line.slice(0, -5)}!${line.slice(-5)}`, 'it can be changed in the middle');

      await tab.eval(`document.getElementById('terminal').style.width = '60%', window.dispatchEvent(new Event('resize')), 1`);
      const narrower = await tab.eval('__terminal.cols');
      const redrawn = await tab.rows();
      check(narrower < columns && redrawn.slice(before - 1).join('') === `${prompt}${line.slice(0, -5)}!${line.slice(-5)}`,
        'it is redrawn when the window changes width', redrawn.slice(before - 1).join('/'));

      await tab.keys('\u0015', '\u000b');
      const cleared = await tab.rows();
      check(cleared.length === before && cleared.at(-1) === prompt.trim(), 'clearing it leaves the prompt and nothing else', cleared.slice(before - 1).join('/'));
    },
  },
  {
    name: 'typing ahead and pasting',
    async run({ tab, check }) {
      await tab.command('demo', 'Loaded the sample journal');
      // All in one task, so every key after the first Enter arrives while hledger runs.
      const ahead = ['payees', '\r', ...typed('statsx'), BACKSPACE, '\r'];
      await tab.eval(`(${JSON.stringify(ahead)}.forEach((key) => __terminal._core.coreService.triggerDataEvent(key, true)), 1)`);
      await tab.shows('Txns span');
      check(true, 'a Backspace typed ahead takes back the key before it');

      await tab.keys('codes', LEFT, LEFT, LEFT, LEFT, LEFT, 'accounts expenses\nfiles\npri');
      await tab.shows('demo-prices.journal\n');
      const rows = await tab.rows();
      const at = (words) => rows.findLastIndex((row) => row.endsWith(words));
      check(at('» accounts expensescodes') > 0 && at('» files') > at('» accounts expensescodes'),
        'a paste goes in at the cursor, and its lines run one after the other', rows.slice(-8).join(' / '));
      check(rows.at(-1) === 'hledger.journal » pri', 'what follows its last line break is left on the prompt', rows.at(-1));
    },
  },
  {
    name: 'finding what has scrolled away',
    async run({ tab, check }) {
      await tab.command('demo', 'Loaded the sample journal');
      await tab.command('accounts', 'expenses:');
      const word = (await tab.rows()).find((row) => /^expenses:/.test(row)).split(':').at(-1);
      for (let run = 0; run < 3; run += 1) await tab.command('print', 'income:salary');
      await tab.command(`find ${word}`, 'match 1 of');
      const selected = await tab.eval('__terminal.getSelection()');
      check((await tab.rows()).length > await tab.eval('__terminal.rows') && selected === word, `find selects ${word}`, JSON.stringify(selected));
    },
  },
  {
    name: 'stopping a command while account names load',
    async run({ tab, check }) {
      await tab.command('demo', 'Loaded the sample journal');
      // Together, so the names are still on their way and the command is queued behind them.
      const keys = [...typed('balance ex'), '\t', INTERRUPT, 'stats', '\r', INTERRUPT];
      await tab.eval(`(${JSON.stringify(keys)}.forEach((key) => __terminal._core.coreService.triggerDataEvent(key, true)), 1)`);
      await tab.shows('[cancelled]');
      const stopped = (await tab.rows()).join('\n');
      check(!stopped.includes('was not found') && !stopped.includes('Txns span'), 'the command queued behind them is stopped too');
      await tab.command('balance', 'income:salary');
      check(true, 'the next command still reads the journal');
    },
  },
  {
    name: 'plugin repositories that have no plugins',
    async run({ tab, check, site }) {
      const theme = `${site.url}themes.json`;
      site.answers.set('/themes.json', '{"name":"t","themes":[{"name":"zz","colors":{"background":"#112233"}}]}');
      const remembered = () => tab.eval(`JSON.parse(localStorage['hledger-anywhere.settings.v1'] || '{"repositories":[]}').repositories`);
      const prompts = async () => (await tab.rows()).at(-1) === 'no journal »';
      await tab.keys(`plugins add ${theme}\r`);
      await until('the repository to be read', async () => (await remembered()).length === 1 && prompts());
      await tab.command('plugins', theme);
      check((await remembered()).length === 1, 'a repository with only themes is remembered, and listed', JSON.stringify(await remembered()));
      await tab.command(`plugins remove ${theme}`, 'Forgot');
      check((await remembered()).length === 0, 'and forgotten when it is removed');

      const dead = `${site.url}gone.json`;
      await tab.eval(`(() => { const all = JSON.parse(localStorage['hledger-anywhere.settings.v1']); all.repositories = [${JSON.stringify(dead)}]; localStorage['hledger-anywhere.settings.v1'] = JSON.stringify(all); return 1; })()`);
      await tab.reload();
      await tab.shows('answered 404');
      await tab.command('plugins', dead);
      await tab.command(`plugins remove ${dead}`, 'Forgot');
      check((await remembered()).length === 0, 'one that no longer answers is listed, and can be removed');
    },
  },
]);
