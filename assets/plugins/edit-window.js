/**
 * The editor window: Ace, one file, and a save that goes back through the app.
 *
 * Shared by both sides of the plugin. The plugin imports `page` to write the window;
 * the window imports `mount` to draw it. The data travels in a JSON block, the editor
 * arrives as a classic script from beside this plugin, and the window calls back what the
 * plugin serves it.
 */

import { palette } from './chart-data.js';
import { FALLBACK_COLORS, connection, escape, isLight, keyRow, look, mix } from './window-kit.js';

/** The page's CSS, apart from the page so a window can take a new theme without a new page. */
function styles(colors) {
  return `${look(colors)}  html, body { height:100%; }
  body { display:flex; flex-direction:column; }
  header { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; padding:10px 16px; border-bottom:1px solid var(--line); }
  .name { flex:1 1 240px; min-width:0; display:flex; flex-wrap:wrap; align-items:baseline; gap:0 12px; }
  h1 { font-size:15px; }
  h1 .folder { color:var(--dim); font-weight:400; }
  .hint { color:var(--dim); font-size:12px; }
  #changed { display:inline-block; width:8px; height:8px; margin-left:8px; border-radius:50%; background:var(--accent); vertical-align:1px; }
${FINDER_STYLES}
  #editor { flex:1; min-height:0; font-size:14px; font-family:var(--mono); }
  #warn { margin:8px 16px; }
  footer { display:flex; flex-wrap:wrap; gap:6px 16px; align-items:center; padding:6px 16px; border-top:1px solid var(--line); min-height:34px; font-size:12px; color:var(--dim); }
  footer .keys { margin-left:auto; }
  #at { font-variant-numeric:tabular-nums; }
  @media (max-width:640px) { footer .keys { display:none; } header { padding:10px 12px; } .name { flex-basis:0; } .find-box { flex:1 1 100%; order:1; } }
`;
}

/** The find box's look, for each window that has one. */
export const FINDER_STYLES = `  .find-box { display:flex; align-items:center; gap:4px; }
  .find-box input { width:200px; flex:1 1 auto; }
  .find-box .count { min-width:5.5em; padding:0 4px; font-size:12px; color:var(--dim); font-variant-numeric:tabular-nums; }
  .find-box .count:empty { display:none; }`;

/** The whole document, with the file in a JSON block and the editor to be mounted. */
export function page({ path, contents, writable, colors, module, scripts = [] }) {
  const folder = path.slice(0, path.lastIndexOf('/') + 1);
  const data = JSON.stringify({ path, contents, writable, colors }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>hledger: ${escape(path)}</title>
<style id="look">
${styles(colors)}</style></head>
<body>
<header>
  <div class="name"><h1><span class="folder">${escape(folder)}</span>${escape(path.slice(folder.length))}<span id="changed" title="unsaved changes" hidden></span></h1>
  ${writable ? '' : '<span class="hint">read-only: this file did not come from an opened folder</span>'}</div>
  <div class="find-box"><input type="search" id="find" placeholder="Find  Ctrl+F" aria-label="find in the file" autocomplete="off"><span class="count" id="count"></span>
  <button class="quiet" id="previous" title="previous match (Shift+Enter)" aria-label="previous match">↑</button><button class="quiet" id="next" title="next match (Enter)" aria-label="next match">↓</button></div>
  ${writable ? '<button class="primary" id="save" title="write the file to disk (Ctrl+S or Cmd+S)" disabled>Save</button>' : ''}
</header>
<p class="notice bad" id="warn" role="status" hidden></p>
<div id="editor"></div>
<footer><span id="at"></span><span id="status" role="status"></span><span class="keys">${keyRow([...(writable ? [['Ctrl+S', 'save']] : []), ['Ctrl+F', 'find'], ['Ctrl+Z', 'undo'], ['Ctrl+/', 'comment']])}</span></footer>
<script type="application/json" id="edit-data">${data}</script>
${scripts.map((src) => `<script src="${escape(src)}"></script>`).join('\n')}
<script type="module">import { mount } from ${JSON.stringify(module)}; mount();</script>
</body></html>`;
}

/**
 * Draw the editor and wire its save.
 *
 * Only this function touches the DOM. The editor arrives in the page's own script
 * tags, so if it did not load this leaves a message rather than an empty page.
 */
export function mount(root = document) {
  const data = JSON.parse(root.getElementById('edit-data').textContent);
  const status = root.getElementById('status');
  const warn = root.getElementById('warn');

  if (typeof window.ace !== 'object') {
    show(warn, 'The editor did not load, so the file cannot be shown here.');
    return;
  }

  const colors = data.colors || FALLBACK_COLORS;
  const editor = window.ace.edit('editor', {
    showPrintMargin: false,
    fontSize: '14px',
    highlightActiveLine: true,
    // A `blob:` document has no origin Ace's workers can load from; without them
    // editing, search and multi-cursor still work and only live linting is lost.
    useWorker: false,
  });
  editor.session.setUseWorker(false);
  editor.session.setMode(journalMode(window.ace));
  editor.setTheme(defineTheme(window.ace, colors));
  editor.setValue(data.contents, -1);
  editor.clearSelection();

  const saveButton = root.getElementById('save');
  let dirty = false;
  let saving = false;
  function mark(changed) {
    dirty = changed;
    root.getElementById('changed').hidden = !dirty;
    if (saveButton) saveButton.disabled = !dirty || saving;
  }
  editor.session.on('change', () => {
    if (dirty) return;
    mark(true);
    // A file with nowhere to write says so as soon as there is a change, so the refusal on
    // Ctrl+S is a confirmation rather than the first time the visitor learns it.
    show(status, data.writable ? 'Unsaved changes' : 'read-only: nothing typed here is saved');
  });

  const find = root.getElementById('find');
  finder(editor, {
    input: find, count: root.getElementById('count'), previous: root.getElementById('previous'), next: root.getElementById('next'),
  });
  const place = () => {
    const { row, column } = editor.getCursorPosition();
    root.getElementById('at').textContent = `Line ${row + 1}, column ${column + 1}`;
  };
  editor.selection.on('changeCursor', place);
  place();
  if (saveButton) saveButton.addEventListener('click', () => { save(); editor.focus(); });
  editor.focus();

  editor.commands.addCommand({
    name: 'save',
    bindKey: { win: 'Ctrl-S', mac: 'Cmd-S' },
    exec: save,
  });

  async function save() {
    if (saving) return;
    if (!data.writable) {
      show(warn, 'This file has nowhere to write. Open its folder with open in the terminal first.');
      return;
    }
    const link = connection();
    if (!link) {
      show(warn, 'This window has lost touch with the app. Run edit again.');
      return;
    }
    try {
      saving = true;
      mark(dirty);
      show(status, 'Saving…');
      const text = editor.getValue();
      await link.save(text);
      // Typing goes on while the write is under way, and that part is not saved.
      saving = false;
      mark(editor.getValue() !== text);
      show(status, dirty ? 'Unsaved changes' : 'Saved');
      show(warn, '');
    } catch (error) {
      saving = false;
      mark(true);
      show(status, '');
      show(warn, error && error.message ? error.message : String(error));
    }
  }

  const link = connection();
  if (link) {
    link.on('theme', (next) => {
      root.getElementById('look').textContent = styles(next);
      editor.setTheme(defineTheme(window.ace, next));
    });
  }

  window.addEventListener('beforeunload', (event) => {
    if (dirty) event.preventDefault();
  });

  function show(element, message) {
    if (!element) return;
    element.textContent = message || '';
    element.hidden = !message;
  }
}

/**
 * Finding in an editor: every match lit, the one at the cursor selected, and which it is of how
 * many. Ace's own search box is a file of its own that a `blob:` page has nowhere to load from.
 *
 * Returns what an open editor needs to be told: `run` when its text was replaced.
 */
export function finder(editor, { input, count, previous, next }) {
  let text = null;
  function run(step = 0, move = true) {
    const term = input.value;
    editor.session.highlight(term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') : null);
    editor.renderer.updateBackMarkers();
    if (!term) {
      count.textContent = '';
      return;
    }
    if (move) {
      const options = { needle: term, wrap: true, caseSensitive: false, regExp: false, wholeWord: false, backwards: step < 0, skipCurrent: step !== 0 };
      if (step === 0) options.start = editor.getSelectionRange().start;
      editor.find(term, options, true);
    }
    // Counted over the text, which is asked for once per change of it.
    if (text == null) text = editor.getValue();
    const at = editor.session.doc.positionToIndex(editor.getSelectionRange().start);
    const starts = [...text.matchAll(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'))].map((match) => match.index);
    count.textContent = starts.length ? `${starts.filter((start) => start <= at).length || 1} of ${starts.length}` : 'no match';
  }
  const step = (by) => {
    if (!input.value) {
      input.focus();
      return;
    }
    run(by);
    editor.focus();
  };
  editor.session.on('change', () => { text = null; });
  input.addEventListener('input', () => run());
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      run(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      editor.focus();
    }
  });
  previous.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  editor.commands.addCommand({ name: 'find', bindKey: { win: 'Ctrl-F', mac: 'Command-F' }, exec: () => { input.focus(); input.select(); } });
  editor.commands.addCommand({ name: 'findnext', bindKey: { win: 'Ctrl-G|F3', mac: 'Command-G|F3' }, exec: () => step(1) });
  editor.commands.addCommand({ name: 'findprevious', bindKey: { win: 'Ctrl-Shift-G|Shift-F3', mac: 'Command-Shift-G|Shift-F3' }, exec: () => step(-1) });
  return { run };
}

/**
 * The parts of a journal's lines, for Ace to colour. It reads a line at a time and only for
 * colour: what a line means is hledger's to say.
 */
const JOURNAL_RULES = {
  start: [
    { regex: /^comment\b.*$/, token: 'comment', next: 'block' },
    { regex: /^(?:[;#*].*|\s+;.*)$/, token: 'comment' },
    { regex: /^(\d[\d/.-]*(?:=[\d/.-]+)?)(\s+[*!](?=\s|$))?(\s*\([^)]*\))?([^;]*)/, token: ['date', 'status', 'code', 'description'] },
    { regex: /^[~=].*$/, token: 'directive' },
    { regex: /^[A-Za-z][\w-]*/, token: 'directive' },
    { regex: /^(\s+)([*!]\s*)?((?:[^\s;]| (?! ))+)/, token: ['text', 'status', 'account'] },
    { regex: /;.*$/, token: 'comment' },
    { regex: /[-+]?[^\s\d;=@+-]?-?\d[\d.,]*/, token: 'amount' },
    { regex: /={1,2}\*?|@{1,2}/, token: 'status' },
  ],
  block: [
    { regex: /^end comment\b.*$/, token: 'comment', next: 'start' },
    { regex: /.+/, token: 'comment' },
  ],
};

/** The journal mode, defined in `ace` the first time a window asks for it. */
export function journalMode(ace) {
  const name = 'ace/mode/hledger-journal';
  ace.define(name, ['require', 'exports', 'ace/lib/oop', 'ace/mode/text', 'ace/mode/text_highlight_rules'], (require, exports) => {
    const { inherits } = require('ace/lib/oop');
    const { Mode: TextMode } = require('ace/mode/text');
    const { TextHighlightRules } = require('ace/mode/text_highlight_rules');
    function Rules() { this.$rules = Object.fromEntries(Object.entries(JOURNAL_RULES).map(([state, rules]) => [state, rules.map((rule) => ({ ...rule }))])); }
    inherits(Rules, TextHighlightRules);
    function Mode() { this.HighlightRules = Rules; this.$behaviour = this.$defaultBehaviour; }
    inherits(Mode, TextMode);
    Mode.prototype.lineCommentStart = ';';
    exports.Mode = Mode;
  });
  return name;
}

/** Ace themes are modules; each window defines one from the app's own palette. */
let themes = 0;

export function defineTheme(ace, colors) {
  const name = `ace/theme/hledger-anywhere-${(themes += 1)}`;
  const className = `ace-hledger-anywhere-${themes}`;
  const selection = mix(colors.background, colors.foreground, 25);
  const [amount, account, directive] = palette(colors, 3);
  const cssText = `
.${className}.ace_editor { background: ${colors.background}; color: ${colors.foreground}; }
.${className} .ace_gutter { background: ${colors.background}; color: ${colors.dim}; }
.${className} .ace_gutter-active-line { background: ${colors.dim}33; }
.${className} .ace_cursor { color: ${colors.cursor}; }
.${className} .ace_marker-layer .ace_selection { background: ${selection}; }
.${className} .ace_marker-layer .ace_active-line { background: ${colors.dim}22; }
.${className} .ace_marker-layer .ace_bracket { margin: -1px 0 0 -1px; border: 1px solid ${colors.dim}; }
.${className} .ace_marker-layer .ace_selected-word { border: 1px solid ${colors.accent}66; }
.${className} .ace_invisible { color: ${colors.dim}; }
.${className} .ace_print-margin { width: 1px; background: ${colors.dim}44; }
.${className} .ace_date, .${className} .ace_status, .${className} .ace_code { color: ${colors.accent}; }
.${className} .ace_account { color: ${account}; }
.${className} .ace_amount { color: ${amount}; }
.${className} .ace_directive { color: ${directive}; }
.${className} .ace_comment { color: ${colors.dim}; }
.${className} .ace_scrollbar { background: ${colors.background}; }
.${className} .ace_scrollbar::-webkit-scrollbar { width: 10px; }
.${className} .ace_scrollbar::-webkit-scrollbar-thumb { background: ${colors.dim}55; }
`.trim();
  ace.define(name, ['ace/lib/dom'], (require, exports) => {
    exports.isDark = !isLight(colors.background);
    exports.cssClass = className;
    exports.cssText = cssText;
    require('ace/lib/dom').importCssString(cssText, className, false);
  });
  return name;
}
