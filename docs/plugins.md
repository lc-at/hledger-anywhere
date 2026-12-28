# Writing a plugin

A plugin adds commands to hledger-anywhere without rebuilding it. It is a JavaScript
module, loaded from a **repository**, which is a manifest installed by URL or path.

A repository may be **any URL this page can fetch**, including one on another host that
lets it: you name it, so you trust it. A plugin is JavaScript running in the app's own page
with the page's own reach, which is what lets it fetch, draw and open windows, and is also
why installing a repository is trusting it. Nothing about a plugin is sandboxed, and the
app says so when you add one.

One repository is bundled and installed at every start, so it needs no installing at all:
[`assets/plugins`](../assets/plugins), whose `chart` plugin opens each chart in a window of
its own, whose `edit` plugin opens an editor, whose `reconcile` plugin checks an account
against a statement, and which carries the colour themes. Read it as the worked example of
everything below. Anything you add yourself works exactly the same way:

```
hledger.journal » plugins add https://example.invalid/plugins.json
Read 2 plugins from https://example.invalid/plugins.json: chart, forecast.
```

Being bundled means the app provides it, not that it is part of the core: `plugins` lists it
with everything else, and removing it works until the next visit, when the app installs it
again and says so.

The API below cannot change a journal, and neither can anything built on it: only files
an `open` granted can be written, through `host.save`.

## Start from the starter

[`docs/starter`](starter) is a whole plugin in two small files: it asks hledger for the largest
accounts, lists them in a window, shows an account's postings when it is clicked, and draws
again when the journal changes. Copy the folder, serve it anywhere this page can fetch from,
and `plugins add` its `plugins.json`. While you write, `plugins reload` takes your changes, with
no need to reload the page.

## The repository manifest

`manifest` is the version of this format, which is `1`. A manifest of a later version is refused
rather than half understood, and one that leaves it out is read as version 1.

`files` lists every file the modules load, beside the modules themselves: other modules,
libraries, images. They have to be in the manifest's own folder or under it. An added repository
runs from a copy (see [Managing repositories](#managing-repositories)), and a file that is not
listed is not in the copy.

A manifest may also carry `themes` of its own, beside any a plugin declares:

```json
{
  "manifest": 1,
  "name": "my plugins",
  "files": ["./chart-data.js", "./vendor/d3.min.js"],
  "themes": [
    { "name": "gruvbox", "colors": { "background": "#282828", "accent": "#fabd2f" } }
  ],
  "plugins": [
    {
      "name": "chart",
      "group": "Reports",
      "summary": "open a chart of hledger's numbers in a window",
      "usage": "chart [chart options] <type> [hledger arguments]",
      "help": "Opens a chart of hledger's own numbers in a window of its own.",
      "sections": [
        { "title": "Types", "rows": [["line", "one line per account, over time"]] }
      ],
      "examples": [["chart --log bar -p 2026 coffee", "coffee in 2026, on a log scale"]],
      "completes": ["balance", "expenses", "-M"],
      "module": "./chart.js",
      "themes": [
        { "name": "midnight", "colors": { "background": "#0b1021", "accent": "#7aa2f7" } }
      ]
    }
  ]
}
```

| field | what it is |
| --- | --- |
| `name` | The word that invokes it. One word, not one of the app's own commands, and not already taken. |
| `group` | The help section it appears in. Defaults to `Plugins`. |
| `summary` | One line for the help. Required: a command nobody can find is not a feature. |
| `usage` | The word with its arguments, shown at the top of `chart?`. Defaults to the name. |
| `help` | The paragraph `chart?` prints. Defaults to `summary`, so a repository written before per-command help still gets a page. |
| `sections` | Headings on the page, each over rows of a form and what it does: `{"title": "...", "rows": [["form", "what it does"]]}`. The types and options a command takes, the keys of a window it opens. |
| `examples` | Commands worth trying, as `[["command", "what it does"]]`, shown last under Examples, as the app's own pages show theirs. |
| `completes` | Extra words it adds to Tab completion, such as the arguments it expects. |
| `module` | The module implementing it, relative to the manifest. Imported the first time one of its commands runs. |
| `themes` | Colour themes it offers, by role: `background`, `foreground`, `cursor`, `accent`, `dim`. |

The manifest is authoritative for everything the app knows before running anything. A
repository that is installed but never used therefore costs one fetch and runs no code.

That includes the help. `chart?` prints this plugin's `usage`, `help`, `sections` and
`examples` from the manifest, without importing or running the module, so a plugin can
document itself as well as the app documents its own commands. The page is laid out the way
the app's own are: one column of forms down the page, with long descriptions wrapped under
their own column and a form too long for it given a line of its own. Write rows as text for
the terminal: no backticks and no em dashes, which the bundled manifest is tested for. Put a question mark after any command: the app's own
pages, the plugins' pages and hledger's own `--help` all answer the same way.

A plugin that cannot be used is refused with a reason, and the rest of the manifest is
still installed. A manifest that cannot be read at all is an error, because you named it.

## The module

```js
export default {
  async run(args, host) {
    const csv = await host.hledger(`balance ${args} -M -O csv`);
    host.say(`${csv.trim().split('\n').length - 1} months`);
  },
};
```

`run(args, host)` is awaited. `args` is the text typed after the plugin's word, exactly
as typed, so a plugin that wants tokenised arguments does its own quoting or calls
hledger directly, which is what `host.hledger` is for. Throwing, or returning a rejected
promise, is reported as the plugin failing.

## The host API

| call | what it does |
| --- | --- |
| `host.name` | The plugin's own word. |
| `host.signal` | An [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal), aborted when Ctrl+C stops this run. |
| `host.hledger(command)` | Runs hledger and resolves with its standard output. Rejects with the reason it could not run. `command` is a line as typed, or a list of words, which needs no quoting: `['register', 'desc:corner shop']`. |
| `host.say(text)` | Prints a line, the way the app prints its own. |
| `host.window(title)` | Opens a window and returns a handle to it, or `null` if the browser blocked it. See [Windows](#windows). |
| `host.on(event, handler)` | Calls `handler` when the `files` or the `theme` change, whoever changed them. Returns a function that stops it. |
| `host.colors()` | The colours of the theme in use: `background`, `foreground`, `cursor`, `accent`, `dim`. Read on each call, so a window a plugin opens matches the terminal it came from. |
| `host.setting(key)` | A setting this plugin remembered, or `null`. |
| `host.remember(key, value)` | Remembers it, in the app's settings. |
| `host.files()` | The loaded files, as an array of `{path, writable, main}`. `writable` is true only for files that came from an `open`ed folder; `main` marks the journal hledger reads. |
| `host.read(path)` | One loaded file's contents, or `null`. Answers with the text itself, not a promise: the plan is worked out synchronously. |
| `host.save(path, contents)` | Writes a file back to the folder an `open` granted. Resolves with `{ok: true}` or `{error: "..."}`, and never rejects. Refuses if the file changed on disk since it was opened. |
| `host.refresh()` | Reads the `open`ed folder again, for files another program (an editor, say) changed. Resolves with `{changed: [...], missing: [...]}`, the paths taken in afresh and the paths that could no longer be read, plus `error` if the browser refused something, and never rejects. A changed file is what `host.read` returns from then on, hledger reads it, and `host.save` writes over it without refusing. A missing file is left as it was. With no folder open it changes nothing and both lists are empty. |

Every row above is on every host, and is written down in three places that have to agree:
`App::host` in `src/app.rs` sets nine of them, `assets/js/plugins.js` adds `host.name`,
`host.signal`, `host.on` and `host.window` in JavaScript, because a window has to be opened by
the browser before the plugin awaits, and `scripts/host.mjs` builds the same host for the checks that run a plugin
without an app. `node scripts/check-host-contract.mjs` reads all three and fails when they do
not name the same methods, when a method takes a different number of arguments than the table
writes, or when an answer differs from the one the table says it gives.

`host.hledger` accepts anything the command line accepts, and is bound by the same rules:
`add` and `import` are refused, and `-o` may not write over a loaded file. A command that
fails rejects rather than resolving with an empty string, so a plugin cannot mistake
failure for no data.

`host.read` and `host.save` are how a plugin edits a journal. They only touch files the
visitor granted write access to with `open`: everything else is read-only, and a save to
a read-only path reports an error rather than writing somewhere the app has no handle
for. `host.save` compares the disk with what the *app* last read, and the app reads the folder
again before every command, so a window that holds text for a while has to check
`host.read(path)` is still what it started from before it saves. `edit.js` does.

A plugin cannot be killed. When Ctrl+C is pressed the prompt comes back at once and the host this
run was given stops working: `say` prints nothing, `hledger` rejects, `save` answers with an
error. A plugin with work of its own to stop, such as a `fetch`, passes it `host.signal`.

## Windows

`host.window(title)` answers with:

| call | what it does |
| --- | --- |
| `write(html)` | Shows this page, in place of the one before. |
| `close()` | Closes the window. |
| `serve(functions)` | What the page may call, as an object of functions. |
| `send(event, value)` | Tells the page something. |
| `on('close', handler)` | Calls `handler` once the window is gone. Returns a function that stops it. |

The page reaches its plugin through the window that opened it:

```js
// in the plugin
view.serve({ balance: (account) => host.hledger(['balance', account]) });
const stop = host.on('files', () => view.send('files'));
view.on('close', stop);

// in the page
const app = window.opener.hledgerPlugins.connect(window);
const text = await app.balance('assets');
app.on('files', () => { /* ask again */ });
```

`connect` answers `null` when the app has been closed or reloaded since. Call `serve` before
`write`, so the functions are there when the page looks. While a window is in view and somebody
listens to `files`, the app looks at the open folder every two seconds, so an edit made in
another program arrives too. Stop listening when the window closes, as above, or the handler
stays for the rest of the visit.

Four things worth knowing:

- **Open the window before you await anything.** A window opened after an `await` is
  blocked by the browser, which is why `host.window` returns a handle to fill in later.
- **A window is a blank document until you write to it.** Open it early, write "loading",
  then write the real page. `chart` does exactly that.
- **`host.colors()` makes a window look like the app**, so it is gruvbox when the terminal
  is gruvbox and cream when it is cream.
- **`-O csv` is usually what you want.** It is the only hledger output that keeps accounts,
  periods and amounts apart without parsing a laid-out table.

## What the bundled plugins show

[`assets/plugins/chart.js`](../assets/plugins/chart.js) is the worked example of a window:
`host.window`, `host.hledger` and `host.colors`. Three techniques in it are worth copying.

- **Two modules.** The plugin decides what to ask hledger; `chart-window.js` decides what to
  draw. Both import the same file, so a chart type is one function from data to markup.
- **A window can ask for more.** The plugin serves its page a function that runs another
  command. That is how clicking a mark charts its account, and how an open chart is drawn again
  when the journal changes.
- **Vendor what the window needs.** A window is a `blob:` document, so relative paths
  resolve against nothing. The chart window loads D3 by an absolute URL built from
  `import.meta.url`, so everything travels with the plugin that opens it.
- **Give the keyboard what the pointer has.** Every mark that stands for an account or a
  day can be reached with Tab and opened with Enter, and the keys are written under the
  chart. A window with no controls still has to be usable without a mouse.

## Colour themes

A repository or a plugin may offer themes in the manifest. Each is a name and some colours
by role:

```json
"themes": [
  { "name": "midnight", "colors": {
      "background": "#0b1021", "foreground": "#c9d1d9", "cursor": "#7aa2f7",
      "accent": "#7aa2f7", "dim": "#6b7280" } }
]
```

| role | what it paints |
| --- | --- |
| `background` | The terminal, and the page behind it. |
| `foreground` | The terminal's default text. |
| `cursor` | The cursor block. |
| `accent` | The prompt marker, and the selected line in a listing. |
| `dim` | The app's own asides: the explanations under a command. |

Colours are `#rrggbb` or `#rgb`. A role that is not set keeps the built-in colour, so a
theme that sets one colour is still a theme. Two of those built-in colours are chosen by
the background rather than fixed, because a dark theme and a light one need opposite
answers: the selection highlight is a blend of the foreground into the background, and the
red a failure is printed in is the dark `#9d0006` on a light background and the bright
`#ff6b5e` on a dark one. So a light theme needs nothing but its own background and
foreground to be readable; see `gruvbox-light` in [`assets/plugins`](../assets/plugins). A role the app does not know is ignored, so a
theme written for a later version applies what this one understands. A colour that cannot
be read is an error naming the role, reported when the theme is used rather than when the
repository is installed, because a broken theme does not make the plugin unusable.

The user selects one with `theme <name>`, and the choice is saved in the settings, so it
travels to another instance with `settings export`.

## Managing repositories

| command | what it does |
| --- | --- |
| `plugins` | Lists what is installed, and the repositories it came from. Bundled ones are marked. |
| `plugins add <url or path>` | Takes a copy of a repository and registers its plugins and themes. |
| `plugins update` | Says which repositories have changed since their copy was taken, and in which files. |
| `plugins update <url>` | Takes that repository as it is now. |
| `plugins remove <url>` | Forgets them, and the copy. |
| `plugins reload` | Takes every added repository as it is now. |

A plugin reads the journal, so what runs is what was there when you added it. The app keeps a
copy of the manifest and of every file it names, runs that copy, offline too, and never replaces
it by itself. `plugins update` is how a new version comes in. The bundled repository is part of
the app and changes with it, so it has no copy.

Repositories are remembered in the app's settings, so they are installed again on the
next visit. A path is served by the app's own server, so `./examples/plugins/plugins.json`
works from a local build; a URL may be anywhere that allows this page to fetch it.
