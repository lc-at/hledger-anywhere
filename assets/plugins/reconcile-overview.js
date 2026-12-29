/**
 * The window `reconcile` opens with no account: which accounts need reconciling, the ones that
 * have waited longest first. Picking one opens it in the same window.
 */

import { connection, escape, keyRow, look } from './window-kit.js';

/** The page's CSS, apart from the page so a window can take a new theme without a new page. */
function styles(colors) {
  return `${look(colors)}  main { max-width:860px; margin:0 auto; padding:24px 24px 48px; }
  .head { display:flex; flex-wrap:wrap; gap:12px 24px; align-items:end; justify-content:space-between; margin-bottom:16px; }
  .head > div { flex:1 1 320px; }
  #filter { width:220px; }
  #warn { margin-bottom:14px; }
  #warn:empty { display:none; }
  th, td { white-space:nowrap; }
  td { height:44px; }
  th:first-child, td:first-child { width:100%; }
  td:first-child { white-space:normal; overflow-wrap:anywhere; }
  /* The account's button covers its whole row, so anywhere on the row opens it. */
  #rows tr { position:relative; }
  #rows button { font-size:14px; font-weight:600; text-align:left; white-space:normal; text-decoration:none; }
  #rows button::after { content:''; position:absolute; inset:0; }
  #rows button:focus-visible { outline:none; }
  #rows tr:hover td { background:var(--soft); }
  #rows tr:focus-within td { background:var(--glow); }
  #rows tr:has(:focus-visible) { outline:2px solid var(--accent); outline-offset:-2px; }
  #rows td.n { font-weight:650; color:var(--accent); }
  .ago { color:var(--dim); margin-left:6px; }
  tr.done td, tr.done button, #rows tr.done td.n { color:var(--dim); font-weight:400; }
  .keys { margin-top:18px; }
  .none { color:var(--dim); padding:20px 8px; }
  @media (max-width:640px) {
    main { padding:18px 16px 40px; }
    #filter { width:100%; }
    table, tbody { display:block; }
    thead { display:none; }
    #rows tr { display:grid; grid-template-columns:1fr auto; gap:0 12px; padding:9px 8px; border-bottom:1px solid var(--line); }
    #rows td { display:block; width:auto; height:auto; padding:0; border:none; font-size:12px; color:var(--dim); }
    #rows td:first-child { grid-area:1 / 1; }
    #rows td.n { grid-area:1 / 2; font-size:14px; color:var(--accent); }
    #rows td.n::after { content:' to clear'; font-weight:400; font-size:12px; color:var(--dim); }
    #rows tr.done td.n::after { content:none; }
    #rows td.asserted { grid-area:2 / 1; }
    #rows td.asserted::before { content:'asserted '; }
    #rows td.oldest { grid-area:2 / 2; text-align:right; }
    #rows td.commodity { display:none; }
  }
`;
}

/** How long ago a date was, in the largest unit that says it. */
export function ago(date, now = new Date()) {
  const [year, month, day] = String(date).split('-').map(Number);
  const days = Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.UTC(year, month - 1, day)) / 86400000);
  if (!(days > 0)) return days === 0 ? 'today' : '';
  const [count, unit] = days < 14 ? [days, 'day'] : days < 60 ? [Math.floor(days / 7), 'week'] : days < 730 ? [Math.floor(days / 30.4), 'month'] : [Math.floor(days / 365), 'year'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

function summaryOf(entries) {
  const waiting = entries.filter((entry) => entry.uncleared).length;
  if (!entries.length) return 'No account has postings.';
  return waiting
    ? `${waiting} of ${entries.length} accounts ${waiting === 1 ? 'has' : 'have'} lines not cleared since the last balance assertion. Pick one to reconcile it.`
    : `Every line since the last balance assertion is cleared, in all ${entries.length} accounts.`;
}

function rowsOf(entries) {
  return entries.map((entry) => `<tr${entry.uncleared ? '' : ' class="done"'}>
<td><button class="link" data-account="${escape(entry.account)}">${escape(entry.account)}</button></td>
<td class="asserted">${escape(entry.asserted || 'never')}</td>
<td class="n">${entry.uncleared || 'none'}</td>
<td class="oldest">${entry.oldest ? `${escape(entry.oldest)}<span class="ago">${escape(ago(entry.oldest))}</span>` : ''}</td>
<td class="commodity">${escape(entry.commodity)}</td></tr>`).join('\n');
}

/** From how many accounts a list is long enough to want a filter. */
const MANY = 9;

export function page({ entries, colors, module }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>hledger: reconcile</title>
<style id="look">
${styles(colors)}</style></head>
<body><main>
  <div class="head"><div><h1>Reconcile</h1>
  <p class="sub" id="sub">${escape(summaryOf(entries))}</p></div>
  <input type="search" id="filter" placeholder="Filter accounts  /" aria-label="filter accounts" autocomplete="off"${entries.length < MANY ? ' hidden' : ''}></div>
  <p class="notice bad" id="warn" role="status"></p>
  <table><thead><tr><th>Account</th><th>Last asserted</th><th class="n">Not cleared</th><th>Oldest of them</th><th>Commodity</th></tr></thead>
  <tbody id="rows">${rowsOf(entries)}</tbody></table>
  <p class="none" id="none" hidden>No account matches.</p>
  <p class="keys">${keyRow([['↑ ↓', 'move'], ['Enter', 'reconcile'], ['/', 'filter']])}</p>
</main>
<script type="module">import { mount } from ${JSON.stringify(module)}; mount();</script>
</body></html>`;
}

export function mount(root = document) {
  const $ = (id) => root.getElementById(id);
  const warn = (message) => { $('warn').textContent = message; };
  const shown = () => [...$('rows').querySelectorAll('tr:not([hidden]) button')];

  function filter() {
    const words = $('filter').value.toLowerCase().split(/\s+/).filter(Boolean);
    for (const row of $('rows').children) {
      const name = row.querySelector('button').dataset.account.toLowerCase();
      row.hidden = !words.every((word) => name.includes(word));
    }
    $('none').hidden = shown().length > 0 || !words.length;
  }
  $('filter').addEventListener('input', filter);

  root.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const typing = event.target === $('filter');
    const step = { ArrowDown: 1, ArrowUp: -1, ...(typing ? {} : { j: 1, k: -1 }) }[event.key];
    const buttons = shown();
    if (step && buttons.length) {
      event.preventDefault();
      const at = buttons.indexOf(root.activeElement);
      buttons[at < 0 ? (step > 0 ? 0 : buttons.length - 1) : Math.max(0, Math.min(buttons.length - 1, at + step))].focus();
    } else if (event.key === '/' && !typing) {
      event.preventDefault();
      $('filter').hidden = false;
      $('filter').focus();
    } else if (typing && event.key === 'Escape') {
      $('filter').value = '';
      filter();
    } else if (typing && event.key === 'Enter' && buttons.length) {
      buttons[0].click();
    }
  });

  $('rows').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-account]');
    if (!button) return;
    const link = connection();
    if (link) link.open(button.dataset.account);
    else warn('This window has lost touch with the app. Run reconcile again.');
  });

  const app = connection();
  if (!app) return;
  app.on('theme', (colors) => { $('look').textContent = styles(colors); });

  let behind = false;
  let reading = false;
  async function renew() {
    if (reading || !behind || root.visibilityState === 'hidden') return;
    reading = true;
    behind = false;
    try {
      const entries = await app.entries();
      const held = root.activeElement && root.activeElement.dataset.account;
      $('sub').textContent = summaryOf(entries);
      $('rows').innerHTML = rowsOf(entries);
      if (entries.length >= MANY) $('filter').hidden = false;
      filter();
      const again = held && [...$('rows').querySelectorAll('button')].find((button) => button.dataset.account === held);
      if (again) again.focus();
      warn('');
    } catch (error) {
      warn(`Not up to date: ${error && error.message ? error.message : error}`);
    }
    reading = false;
    renew();
  }
  app.on('files', () => {
    behind = true;
    renew();
  });
  root.addEventListener('visibilitychange', renew);
}
