#!/usr/bin/env node
//
// The plugin host is written down three times: `App::host` in Rust builds one, the table in
// docs/plugins.md describes one, and scripts/host.mjs builds one for every check that runs a
// plugin. Three sayings of one interface drift apart on their own: a method added in Rust and
// left out of the docs, a row renamed in the docs, a method a check never gave a host.
//
// So this reads all three and fails unless they name the same methods. What Rust cannot know
// about is read as well: `name`, `signal`, `on` and `window` are the loader's own, set in
// assets/js/plugins.js rather than in Rust, because a window has to be opened by the browser
// before the plugin awaits, and listeners and stopping are the page's. The docs table has rows
// for them, and the adapter builds them, and the Rust side has none.
//
// Names are only the surface. What a plugin CALLS is written down too: how many arguments a
// method takes, and the shape each call answers with — both of them in the docs table and
// nowhere else, and neither of them seen by a name check. So the same table is held to the
// adapter a second way: every row written as a call has to take the parameters that call
// names, and every row that states an answer has to get that answer out of a host built over
// a backend answering the way the docs say the app's does. The count is held to Rust as
// well: `App::host` builds each of its methods as a `Closure::<dyn FnMut(...)>`, and that
// parameter list is the arity wasm-bindgen calls the closure with, so a Rust closure that
// loses a parameter fails here as surely as an adapter function that gains one. A row that
// gains a parameter, or an answer that changes shape, fails here rather than in a plugin at
// run time.
//
// Usage: node scripts/check-host-contract.mjs

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeHost } from './host.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The loader's own, which the app adds in JavaScript rather than in `App::host`. */
const FROM_LOADER = new Set(['name', 'signal', 'on', 'window']);

/**
 * The rows this file asserts an answer for, over the in-check backend below. `remember` is on
 * the list by way of the `setting` that reads it back: docs write no return value for it.
 */
const ANSWERED = new Set(['hledger', 'window', 'on', 'colors', 'setting', 'remember', 'files', 'read', 'save', 'refresh']);

/**
 * The rows with nothing to compare: `host.name` and `host.signal` are values rather than
 * calls, and `host.say` prints a line and states no return value.
 */
const NO_ANSWER = new Set(['name', 'signal', 'say']);

let checks = 0;
let failures = 0;
const check = (ok, label, detail = '') => {
  checks += 1;
  if (ok) console.log(`ok   ${label}`);
  else {
    failures += 1;
    console.log(`FAIL ${label}${detail ? `  <- ${detail}` : ''}`);
  }
};

/** One set of names read against another: what one has that the other does not. */
const only = (given, against) => [...given].filter((name) => !against.has(name)).sort().join(', ') || 'nothing';
const list = (names) => [...names].sort().join(', ');

/** An object's keys, sorted, for the detail a shape failure prints. */
const keysOf = (value) => (value && typeof value === 'object' ? Object.keys(value).sort().join(', ') : String(value));

/**
 * Await a call the docs say never rejects. A rejection is not swallowed: it comes back here
 * and the assertion above fails on it, which is how a backend that resolves is held to
 * answering rather than throwing.
 */
const settled = async (call) => {
  try {
    return { answer: await call(), rejected: null };
  } catch (error) {
    return { answer: undefined, rejected: error };
  }
};
const answered = (result) => (result.rejected ? `rejected: ${result.rejected.message}` : `answered: ${JSON.stringify(result.answer)}`);

/**
 * The body of `App::host` in src/app.rs, which both readings below come out of: the
 * `Reflect::set(&host, ...)` that publishes a method, and the `Closure` built beside it.
 */
function hostSource() {
  const source = readFileSync(join(ROOT, 'src/app.rs'), 'utf8');
  const start = source.indexOf('fn host(self: &Rc<App>, name: &str) -> JsValue {');
  const end = source.indexOf('fn host_files(', start);
  if (start < 0 || end < 0) throw new Error('App::host was not found in src/app.rs, so nothing could be read out of it');
  return source.slice(start, end);
}

/**
 * The methods `App::host` puts on the host, from the mechanism it uses: every
 * `Reflect::set(&host, &"name".into(), ...)` in that one function. The sets on other objects
 * in it (`colors`, `answer`, `entry`) are not the host's, and are not matched.
 */
function fromRust() {
  const names = [...hostSource().matchAll(/Reflect::set\(&host, &"(\w+)"\.into\(\)/g)].map((match) => match[1]);
  if (!names.length) throw new Error('App::host sets nothing on the host with Reflect::set(&host, ...) any more');
  return new Set(names);
}

/** How many parameters a `FnMut(...)` list holds, ignoring any comma nested inside one. */
function countParameters(list) {
  if (!list.trim()) return 0;
  let depth = 0;
  let count = 1;
  for (const character of list) {
    if ('(<['.includes(character)) depth += 1;
    else if (')>]'.includes(character)) depth -= 1;
    else if (character === ',' && !depth) count += 1;
  }
  return count;
}

/**
 * How many arguments `App::host` builds each method to take, from the
 * `Closure::<dyn FnMut(...)>` it builds it as: that parameter list is the arity
 * wasm-bindgen calls the closure with, and it sits in the same block as the
 * `Reflect::set(&host, ...)` that publishes it — so each set is read against the last
 * closure opened before it.
 *
 * A name set without a closure beside it is `null`, which the check below reports rather
 * than counts. A name no set mentions is absent from the map, which is the loader's:
 * they are added in JavaScript and Rust builds no closure for them.
 */
function rustArity() {
  const source = hostSource();
  const sets = [...source.matchAll(/Reflect::set\(&host, &"(\w+)"\.into\(\)/g)];
  const arity = new Map();
  let previous = 0;
  for (const set of sets) {
    const between = source.slice(previous, set.index);
    previous = set.index + set[0].length;
    const built = [...between.matchAll(/Closure::<dyn FnMut/g)].pop();
    const open = built ? built.index + built[0].length : -1;
    if (open < 0 || between[open] !== '(') {
      arity.set(set[1], null);
      continue;
    }
    let depth = 0;
    let close = open;
    for (; close < between.length; close += 1) {
      if ('(<['.includes(between[close])) depth += 1;
      else if (')>]'.includes(between[close])) {
        depth -= 1;
        if (!depth) break;
      }
    }
    arity.set(set[1], countParameters(between.slice(open + 1, close)));
  }
  return arity;
}

/**
 * The host API table in docs/plugins.md, row by row: the method, the parameter names its call
 * form shows (`host.name` is written without one — the word, not a call), and the line the
 * row is on, which is what the arity check below cites.
 */
function fromDocs() {
  const source = readFileSync(join(ROOT, 'docs/plugins.md'), 'utf8');
  const at = source.indexOf('## The host API');
  if (at < 0) throw new Error('the `## The host API` section was not found in docs/plugins.md');
  const section = source.slice(at).split('\n## ')[0];
  const atLine = source.slice(0, at).split('\n').length;
  const rows = [];
  section.split('\n').forEach((line, offset) => {
    const row = line.match(/^\| `host\.(\w+)(\([^)]*\))?`/);
    if (!row) return;
    const call = row[2] || '';
    rows.push({
      name: row[1],
      call,
      params: call ? call.slice(1, -1).split(',').map((param) => param.trim()).filter(Boolean) : [],
      line: atLine + offset,
    });
  });
  if (!rows.length) throw new Error('the host API table in docs/plugins.md has no method rows');
  return rows;
}

/**
 * The parts that vary, written the way docs/plugins.md writes them: the five colours of
 * `host.colors`, the line `host.say` prints, the handle `host.window` opens, and the standard
 * output `host.hledger` resolves with. `host.name` is the word a check gives the plugin.
 */
function sinks() {
  return {
    name: 'contract',
    colors: () => ({ background: '#1d2021', foreground: '#ebdbb2', cursor: '#ebdbb2', accent: '#83a598', dim: '#928374' }),
    say: (text) => {},
    window: (title) => ({ write: (html) => {}, close: () => {} }),
    hledger: async (command) => 'assets\n',
  };
}

/**
 * The app's half for a normal answer: one opened folder holding one journal, every read
 * answered with its text, every write accepted, every re-read taken in. `save` answers the
 * way docs/plugins.md says a write is answered, with no keys beside the ones the row
 * names — which is what makes a wrong-shaped answer from a backend visible here.
 */
function memoryBackend() {
  const texts = { 'journal.j': 'a 1\n' };
  return {
    files: () => [{ path: 'journal.j', writable: true, main: true }],
    read: (path) => (path in texts ? texts[path] : null),
    save: async () => ({ ok: true }),
    refresh: async () => ({ changed: ['journal.j'], missing: [] }),
  };
}

/** The same folder when the browser refuses: a write and a re-read that answer with an error. */
function refusingBackend() {
  return {
    ...memoryBackend(),
    save: async () => ({ error: 'the file changed on disk since it was opened' }),
    refresh: async () => ({ changed: [], missing: [], error: 'the folder was refused' }),
  };
}

/** The reference host: the sinks over one backend, built the way a check builds one. */
function hostFor(backend) {
  return makeHost({ ...sinks(), backend });
}

try {
  const rust = fromRust();
  const rows = fromDocs();
  const docs = new Set(rows.map((row) => row.name));
  const host = hostFor(memoryBackend());
  const adapter = new Set(Object.keys(host));
  const appSide = new Set([...adapter].filter((name) => !FROM_LOADER.has(name)));

  check(list(rust) === list(appSide),
    'Rust sets every method the adapter gives, bar the loader\'s own',
    `App::host: ${list(rust)}; adapter without the loader's: ${list(appSide)}; only in Rust: ${only(rust, appSide)}; only in the adapter: ${only(appSide, rust)}`);
  check(list(docs) === list(adapter),
    'docs/plugins.md and the reference adapter name the same methods',
    `docs: ${list(docs)}; adapter: ${list(adapter)}; only in the docs: ${only(docs, adapter)}; only in the adapter: ${only(adapter, docs)}`);

  const loader = readFileSync(join(ROOT, 'assets/js/plugins.js'), 'utf8');
  const built = (/function hostFor\([\s\S]*?\n  \}\n/.exec(loader) || [''])[0];
  for (const name of FROM_LOADER) {
    check(new RegExp(`^ {6}${name}[,:]`, 'm').test(built), `${name} is still added by the loader, in JavaScript`,
      'hostFor in assets/js/plugins.js no longer sets it');
  }

  // Arity: every row the docs write as a call takes the parameters that call names, and the
  // adapter's function takes as many. `host.name` is written without a call, so there is no
  // arity to count on it.
  for (const row of rows) {
    if (!row.call) continue;
    const method = host[row.name];
    if (typeof method !== 'function') {
      check(false, `host.${row.name} takes (${row.params.join(', ')}) as docs/plugins.md:${row.line} writes it`,
        `the host holds no function under host.${row.name}`);
      continue;
    }
    check(method.length === row.params.length,
      `host.${row.name} takes (${row.params.join(', ')}) as docs/plugins.md:${row.line} writes it`,
      `docs name ${row.params.length} parameter(s), the adapter's function takes ${method.length}`);
  }

  // The same rows held to Rust's arity: `App::host` builds each of its methods as a
  // `Closure::<dyn FnMut(...)>`, and that parameter list is what wasm-bindgen calls the
  // closure with, so it has to be the number of parameters the docs row names. The
  // loader's own are skipped on the reason the header gives — Rust builds no closure for
  // them, JavaScript adding them instead, which the check above holds — and a set with
  // nothing countable beside it fails here rather than being passed over as unknown.
  const closures = rustArity();
  for (const row of rows) {
    if (!row.call || FROM_LOADER.has(row.name)) continue;
    const label = `App::host's closure for host.${row.name} takes (${row.params.join(', ')}) as docs/plugins.md:${row.line} writes it`;
    const arity = closures.get(row.name);
    if (arity === undefined) {
      check(false, label, `App::host never sets host.${row.name}, so there is no closure to count`);
      continue;
    }
    if (arity === null) {
      check(false, label, `App::host sets host.${row.name} without a Closure::<dyn FnMut(...)> whose parameters could be counted`);
      continue;
    }
    check(arity === row.params.length,
      label,
      `docs name ${row.params.length} parameter(s), App::host's closure takes ${arity}`);
  }

  // What each call ANSWERS, with the docs line each promise comes from. The in-check backend
  // and sinks stand in for the app's half, the way a memory map stands in for a folder: these
  // pin the docs row to the reference answer the adapter gives over it. `save` and `refresh`
  // are only awaited over a backend that RESOLVES — host.mjs makes the two reject for an app
  // that has gone away, on purpose, and that simulation is not what the rows promise.
  const refused = hostFor(refusingBackend());

  // docs/plugins.md — "Resolves with `{ok: true}` ... and never rejects."
  const wrote = await settled(() => host.save('journal.j', 'a 2\n'));
  check(!wrote.rejected && wrote.answer && keysOf(wrote.answer) === 'ok' && wrote.answer.ok === true,
    'host.save resolves with {ok: true} and never rejects', answered(wrote));
  // docs/plugins.md — "`{error: "..."}`" is the other answer, when the file changed under it.
  const refusedWrite = await settled(() => refused.save('journal.j', 'a 2\n'));
  check(!refusedWrite.rejected && refusedWrite.answer && keysOf(refusedWrite.answer) === 'error'
    && typeof refusedWrite.answer.error === 'string',
    'host.save answers {error: "..."} when the backend refuses', answered(refusedWrite));

  // docs/plugins.md — "Resolves with `{changed: [...], missing: [...]}` ... and never rejects."
  const lists = (answer) => !!answer && Array.isArray(answer.changed) && Array.isArray(answer.missing);
  const reread = await settled(() => host.refresh());
  check(!reread.rejected && lists(reread.answer) && keysOf(reread.answer) === 'changed, missing',
    'host.refresh resolves with {changed, missing} and never rejects', answered(reread));
  // docs/plugins.md — "plus `error` if the browser refused something".
  const refusedReread = await settled(() => refused.refresh());
  check(!refusedReread.rejected && lists(refusedReread.answer) && keysOf(refusedReread.answer) === 'changed, error, missing',
    'host.refresh keeps {changed, missing} and adds error when the backend refuses', answered(refusedReread));

  // docs/plugins.md — "One loaded file's contents, or `null`. Answers with the text
  // itself, not a promise: the plan is worked out synchronously."
  const text = host.read('journal.j');
  check(typeof text === 'string' && typeof text.then !== 'function',
    'host.read answers with the text itself, not a promise', `answered: ${JSON.stringify(text)}`);
  const nowhere = host.read('not-opened.j');
  check(nowhere === null, 'host.read answers null for a file it does not have', `answered: ${JSON.stringify(nowhere)}`);

  // docs/plugins.md — "The loaded files, as an array of `{path, writable, main}`." The
  // probe's folder holds the one journal, so the shape is looked at rather than passed over
  // on an empty list.
  const files = host.files();
  check(Array.isArray(files) && files.length === 1 && files.every((file) => keysOf(file) === 'main, path, writable'
      && typeof file.path === 'string' && typeof file.writable === 'boolean' && typeof file.main === 'boolean'),
    'host.files answers an array of {path, writable, main}', `answered: ${JSON.stringify(files)}`);

  // docs/plugins.md — "A setting this plugin remembered, or `null`", over the store
  // host.mjs keeps when a check hands in none of its own.
  check(host.setting('fontsize') === null,
    'host.setting answers null for a setting never remembered', `answered: ${JSON.stringify(host.setting('fontsize'))}`);
  host.remember('fontsize', '14');
  check(host.setting('fontsize') === '14',
    'host.setting answers what host.remember remembered', `answered: ${JSON.stringify(host.setting('fontsize'))}`);

  // docs/plugins.md — "The colours of the theme in use: `background`, `foreground`,
  // `cursor`, `accent`, `dim`."
  check(keysOf(host.colors()) === 'accent, background, cursor, dim, foreground',
    'host.colors answers the five colours of the theme', `answered: ${JSON.stringify(host.colors())}`);

  // docs/plugins.md — "returns a handle with `write(html)` and `close()`, or `null` if
  // the browser blocked it": the row allows either, so the handle is the one opened here.
  const opened = host.window('contract');
  check(opened === null || (typeof opened.write === 'function' && typeof opened.close === 'function'),
    'host.window answers null or a handle with write and close', `answered: ${opened === null ? 'null' : keysOf(opened)}`);
  check(keysOf(opened) === 'close, on, send, serve, write',
    'the handle also has serve, send and on', `answered: ${keysOf(opened)}`);

  // "Returns a function that stops it."
  let heard = 0;
  const stop = host.on('files', () => { heard += 1; });
  await host.save('journal.j', 'a 3\n');
  stop();
  await host.save('journal.j', 'a 4\n');
  check(heard === 1, 'host.on calls back until the function it answers with is called', `called ${heard} times`);

  const words = [];
  await makeHost({ ...sinks(), hledger: async (command) => { words.push(command); return ''; }, backend: memoryBackend() }).hledger(['register', 'desc:two words', '']);
  check(words[0] === 'register "desc:two words" ""', 'host.hledger takes a list of words and quotes them', words[0]);

  // docs/plugins.md — "Runs hledger and resolves with its standard output."
  const ran = await settled(() => host.hledger('balance -O csv'));
  check(!ran.rejected && typeof ran.answer === 'string',
    'host.hledger resolves with its standard output', answered(ran));
  // docs/plugins.md — "Rejects with the reason it could not run."
  const broken = makeHost({ ...sinks(), hledger: async () => { throw new Error('refused'); }, backend: memoryBackend() });
  const failed = await settled(() => broken.hledger('balance'));
  check(!!failed.rejected && failed.rejected.message === 'refused',
    'host.hledger rejects with the reason it could not run', answered(failed));

  // The two lists at the top have to cover the table: a new row fails here until someone
  // writes down what it answers, or that it answers nothing.
  const uncovered = rows.filter((row) => !ANSWERED.has(row.name) && !NO_ANSWER.has(row.name)).map((row) => row.name);
  check(!uncovered.length, 'every docs row has an answer asserted or a stated reason not to',
    `no answer assertion for: ${uncovered.join(', ')}`);
} catch (error) {
  check(false, 'the three sources could be read', error && error.message ? error.message : String(error));
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) process.exitCode = 1;
