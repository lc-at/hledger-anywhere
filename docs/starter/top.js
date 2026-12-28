/**
 * A plugin to start from: it asks hledger, opens a window, answers the window's questions, and
 * draws again when the journal changes. docs/plugins.md explains each part.
 */

const escape = (text) => String(text).replace(/[&<>"]/g, (mark) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[mark]));

/** The rows of hledger's CSV, which quotes every cell. */
const cells = (csv) => csv.trim().split('\n').map((row) => [...row.matchAll(/"((?:[^"]|"")*)"/g)].map((cell) => cell[1].replace(/""/g, '"')));

export default {
  async run(args, host) {
    // Before the first await: a browser blocks a window opened after one.
    const view = host.window('hledger: top');
    if (!view) {
      host.say('top: the browser blocked the window.');
      return;
    }

    // A command given as a list needs no quoting, whatever is in its words.
    const query = args.split(/\s+/).filter(Boolean);
    const accounts = async () => cells(await host.hledger(['balance', ...query, '--flat', '--sort', '--no-total', '-O', 'csv'])).slice(1, 11);

    // What the page may ask for, and what it hears about.
    view.serve({
      accounts,
      postings: async (account) => (await host.hledger(['register', account])).split('\n').slice(-11).join('\n'),
    });
    const stop = host.on('files', () => view.send('files'));
    view.on('close', stop);

    view.write(page(host.colors()));
    host.say('top: opened in a new window.');
  },
};

function page(colors) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>top</title>
<style>body { background:${colors.background}; color:${colors.foreground}; font:14px/1.5 system-ui; margin:24px; }
button { font:inherit; color:inherit; background:none; border:none; text-decoration:underline; cursor:pointer; }</style></head>
<body><table id="accounts"></table><pre id="postings"></pre>
<script type="module">
const app = window.opener.hledgerPlugins.connect(window);
const escape = ${escape};
const draw = async () => {
  const rows = await app.accounts();
  document.getElementById('accounts').innerHTML = rows.map(([account, amount]) =>
    '<tr><td><button>' + escape(account) + '</button></td><td>' + escape(amount) + '</td></tr>').join('');
};
document.getElementById('accounts').addEventListener('click', async (event) => {
  if (event.target.tagName !== 'BUTTON') return;
  document.getElementById('postings').textContent = await app.postings(event.target.textContent);
});
app.on('files', draw);
draw();
</script></body></html>`;
}
