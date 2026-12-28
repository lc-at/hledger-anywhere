#!/usr/bin/env node
//
// Does a save reach the file it was opened from, and nothing else?
//
// `open` is the one way this app writes to a visitor's own files, and its picker needs a
// person. What the picker answers with does not: the browser's origin-private file system
// hands out the same `FileSystemDirectoryHandle`, so this answers `showDirectoryPicker` with
// a folder from there, and everything after it — the walk, the handles, the stat before a
// write, the write — is the app's own code against real files.
//
// Usage: node scripts/check-open-folder.mjs
// Needs dist/ (`trunk build`) and Chrome, found the way scripts/browser.mjs finds it.

import { runScenarios } from './scenarios.mjs';

const JOURNAL = `\
2026-01-01 * On disk
    assets:bank          $5.00
    income:onlyondisk
`;
const OUTSIDE = `${JOURNAL}
2026-02-02 * Outside edit
    assets:bank          $7.00
    income:outside
`;

/** The picker's answer, and the folder's files as another program would write and read them. */
const FOLDER = `(() => {
  window.__popups = [];
  const open = window.open.bind(window);
  window.open = (...given) => { const popup = open(...given); window.__popups.push(popup); return popup; };
  const folder = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('books', { create: true });
  window.showDirectoryPicker = folder;
  window.__write = async (path, bytes) => {
    const parts = path.split('/');
    let into = await folder();
    for (const name of parts.slice(0, -1)) into = await into.getDirectoryHandle(name, { create: true });
    const stream = await (await into.getFileHandle(parts.at(-1), { create: true })).createWritable();
    await stream.write(new Uint8Array(bytes));
    await stream.close();
    return true;
  };
  window.__bytes = async (name) =>
    [...new Uint8Array(await (await (await (await folder()).getFileHandle(name)).getFile()).arrayBuffer())];
})()`;

const write = (tab, name, bytes) => tab.eval(`__write(${JSON.stringify(name)}, ${JSON.stringify([...Buffer.from(bytes)])})`);
const onDisk = async (tab, name) => Buffer.from(await tab.eval(`__bytes(${JSON.stringify(name)})`));

/** Save from the newest editor window, as its Ctrl+S does: 'saved', or the refusal. */
const save = (tab, text) => tab.eval(
  `window.hledgerPlugins.connect(window.__popups.at(-1)).save(${JSON.stringify(text)}).then(() => 'saved', (error) => error.message)`,
);

const EDITING = 'edit: hledger.journal in a new window.';

await runScenarios([
  {
    name: 'a save reaches the opened file, and the sample journal never does',
    async run({ tab, check }) {
      await write(tab, 'hledger.journal', JOURNAL);
      await tab.command('open', 'This folder is editable');
      const rows = await tab.rows();
      check(rows.at(-1) === 'hledger.journal »' && /^This folder is editable/.test(rows.at(-2)),
        'open says the folder is editable, and then prompts', rows.slice(-2).join(' / '));

      await tab.command('edit', EDITING);
      const wanted = `${JOURNAL}; from the window\n`;
      const first = await save(tab, wanted);
      check(first === 'saved' && (await onDisk(tab, 'hledger.journal')).toString() === wanted, 'an edit is written to the opened file', first);

      // The sample's main journal has the same name as the one on disk.
      await tab.command('demo', 'Loaded the sample journal');
      const stale = await save(tab, 'from the old window\n');
      await tab.command('edit', 'edit: hledger.journal in a new window, read-only.');
      const sample = await save(tab, 'the sample, edited\n');
      check(stale !== 'saved' && sample !== 'saved' && (await onDisk(tab, 'hledger.journal')).toString() === wanted,
        'after demo, neither the old window nor the sample is written over it', `${stale} / ${sample}`);
    },
  },
  {
    name: 'what was loaded last is what a reload brings back',
    async run({ tab, check }) {
      await write(tab, 'hledger.journal', JOURNAL);
      await tab.command('open', 'This folder is editable');
      await tab.command('demo', 'Loaded the sample journal');
      await tab.command('reopen', 'This folder is editable');
      await tab.command('accounts', 'income:onlyondisk');
      check(true, 'reopen goes back to the folder within the visit');

      await tab.reload();
      await tab.shows('Resumed 1 files, reading hledger.journal.');
      await tab.command('demo', 'Loaded the sample journal');
      await tab.reload();
      await tab.shows('Resumed 2 files, reading hledger.journal.');
      check(true, 'the folder comes back after a reload, and the sample after the sample');
      await tab.command('reopen', 'This folder is editable');
      check(true, 'and the folder is still there to reopen');
    },
  },
  {
    name: 'an outside edit survives a window that is behind it',
    async run({ tab, check }) {
      await write(tab, 'hledger.journal', JOURNAL);
      await tab.command('open', 'This folder is editable');
      await tab.command('edit', EDITING);
      await write(tab, 'hledger.journal', OUTSIDE);
      // A command takes the outside edit into the app, which leaves only the window behind.
      await tab.command('balance', 'income:outside');
      const refused = await save(tab, `${JOURNAL}; from the window\n`);
      check(/changed outside this window/.test(refused) && (await onDisk(tab, 'hledger.journal')).toString() === OUTSIDE,
        'the save is refused and the outside edit is still there', refused);
    },
  },
  {
    name: 'what is read from a folder, and what is not',
    async run({ tab, check }) {
      const latin1 = Buffer.from(JOURNAL.replace('On disk', 'Café'), 'latin1');
      await write(tab, 'hledger.journal', `include 2027.journal\n${JOURNAL}`);
      await write(tab, '2027.journal', '');
      await write(tab, 'latin1.journal', latin1);
      // Past the limit on everything together, which used to refuse the whole folder.
      await tab.eval(`Promise.all(Array.from({ length: 12 }, (_, at) => __write('.git/objects/' + at, new Uint8Array(4.5 * 1024 * 1024).fill(120)))).then(() => 1)`);
      await tab.command('open', 'latin1.journal: not UTF-8 text');
      const opened = (await tab.rows()).join('\n');
      check(opened.includes('Opened 2 files.') && !opened.includes('.git'), 'a .git folder is not read, whatever its size');
      await tab.command('edit latin1.journal', 'latin1.journal is not loaded');
      check((await onDisk(tab, 'latin1.journal')).equals(latin1), 'a file that is not UTF-8 is skipped by name, and its bytes are untouched');
      await tab.command('balance', 'income:onlyondisk');
      check(true, 'a journal can include an empty file');
    },
  },
], { prepare: FOLDER, extraArgs: ['--disable-popup-blocking'] });
