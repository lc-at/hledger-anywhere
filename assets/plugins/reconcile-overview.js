/**
 * The window `reconcile` opens with no account: which accounts need reconciling, the ones that
 * have waited longest first. Picking one opens it in the same window.
 */

import { connection, escape, isLight, mix } from './window-kit.js';

/** The page's CSS, apart from the page so a window can take a new theme without a new page. */
function styles(colors) {
  return `  :root { color-scheme: ${isLight(colors.background) ? 'light' : 'dark'}; }
  body { margin:0; background:${colors.background}; color:${colors.foreground}; font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif; }
  main { max-width:760px; margin:0 auto; padding:24px 16px 40px; }
  h1 { font-size:18px; font-weight:600; margin:0 0 2px; }
  .sub { color:${colors.dim}; margin:0 0 14px; }
  .table { overflow-x:auto; }
  table { border-collapse:collapse; width:100%; }
  th { text-align:left; color:${colors.dim}; font-weight:400; border-bottom:1px solid ${colors.dim}55; padding:4px 10px 4px 0; }
  td { padding:6px 10px 6px 0; border-bottom:1px solid ${colors.dim}22; white-space:nowrap; }
  th.n, td.n { padding-right:28px; }
  .n { text-align:right; font-variant-numeric:tabular-nums; }
  tr.done td { color:${colors.dim}; }
  tbody tr:hover td { background:${mix(colors.background, colors.dim, 14)}; }
  button { font:inherit; color:inherit; background:none; border:none; padding:0; cursor:pointer; text-align:left;
    text-decoration:underline; text-decoration-color:${colors.dim}; text-underline-offset:3px; }
  button:focus-visible { outline:2px solid ${colors.accent}; outline-offset:2px; }
  #warn { color:${colors.accent}; }
`;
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
<td><button data-account="${escape(entry.account)}">${escape(entry.account)}</button></td>
<td>${escape(entry.asserted || 'never')}</td>
<td class="n">${entry.uncleared || 'none'}</td>
<td>${escape(entry.oldest || '')}</td>
<td>${escape(entry.commodity)}</td></tr>`).join('\n');
}

export function page({ entries, colors, module }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>hledger: reconcile</title>
<style id="look">
${styles(colors)}</style></head>
<body><main>
  <h1>reconcile</h1>
  <p class="sub" id="sub">${escape(summaryOf(entries))}</p>
  <p id="warn" role="status"></p>
  <div class="table"><table><thead><tr><th>Account</th><th>Last asserted</th><th class="n">Not cleared since</th><th>Oldest of them</th><th>Commodity</th></tr></thead>
  <tbody id="rows">${rowsOf(entries)}</tbody></table></div>
</main>
<script type="module">import { mount } from ${JSON.stringify(module)}; mount();</script>
</body></html>`;
}

export function mount(root = document) {
  const $ = (id) => root.getElementById(id);
  const warn = (message) => { $('warn').textContent = message; };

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
