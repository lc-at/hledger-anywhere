/**
 * A chart of hledger's numbers, in a window of its own.
 *
 * This ships with the app as the worked example of the plugin API, so it is written the way
 * the docs tell an author to write one. Nothing here is part of the app's core: it runs in
 * the page, with the API it is handed.
 *
 *     host.name                  this plugin's word, "chart"
 *     host.hledger(command)      run hledger (read-only) and resolve with its stdout
 *     host.say(text)             print a line, the way the app prints its own
 *     host.window(title)         open a window now, and fill it in later
 *     host.on(event, handler)    hear when the files or the theme change, so the chart does too
 *     host.colors()              the colours of the theme in use, so the window matches
 *
 * The window is opened before anything is awaited, because a pop-up opened after an await is
 * blocked. That is the whole reason `window()` returns a handle rather than taking content.
 *
 *     chart [chart options] <type> [hledger arguments]
 *     chart --log bar -p 2026 coffee
 *
 * The grammar lives in ./chart-args.js. The command is shown in the window, so what was asked
 * for is never a mystery. Every chart is drawn with D3, the one library the window loads. The
 * page and the model live in ./chart-window.js, the drawing in ./chart-d3.js, and the tooltip,
 * legend, keys and saving in ./chart-ui.js; the window imports them too, so the same code draws
 * the first page and every redraw after it.
 */

import { page } from './chart-window.js';
import { command, earlier, line, parse, related, title } from './chart-args.js';
import { accountTypes, counted, format, inOneCommodity, leftOut, periodTotal, shape, split, trimmed, typed, withBefore } from './chart-data.js';
import { beside, colorsOf, follow, shell } from './window-kit.js';
import { byDay, flows, headlineFor, isCustom, readRegister, readTree, readTreeSeries, waterfall } from './chart-d3.js';
import { SHAPED, readBudget, viewMore } from './chart-more.js';

/** The types whose picture is money in and out, and so need to know which account is which. */
const SIDED = ['sankey', 'cashflow', 'waterfall', 'calendar', 'swarm', 'histogram'];

export default {
  async run(args, host) {
    const query = build(args);
    const colors = colorsOf(host);

    // Said before any window opens: there is nothing to show in one.
    if (query.refusal) {
      host.say(`${host.name}: ${query.refusal}`);
      return;
    }

    // Nothing loaded either: a window opened to carry hledger's complaint about there being no
    // file is worse than the complaint, which the app already has a better answer to.
    const files = host.files();
    if (!files.length) {
      host.say(`${host.name}: nothing is loaded. Run open or upload first.`);
      return;
    }

    // Opened first, filled when the numbers arrive.
    const view = host.window(`hledger: ${query.title}`);
    if (!view) {
      host.say(`${host.name}: the browser blocked the window for ${query.title}.`);
      return;
    }
    view.write(shell(colors, query.title, 'Reading hledger…'));

    const { types, forget } = typesOf(host);
    let report;
    try {
      report = await ask(host, query, types);
    } catch (error) {
      const why = error && error.message ? error.message : String(error);
      view.write(shell(colors, query.title, why));
      host.say(`${host.name}: ${why}`);
      return;
    }

    if (!report) {
      // A budget chart of a journal with no budget is not empty for want of spending; it says
      // how a budget is set.
      const why = query.kind === 'budget'
        ? `${query.title} has no budget to compare with. A periodic transaction such as "~ monthly" with a posting per account sets one; the command was: hledger ${query.command}`
        : `${query.title} has no amounts to chart. The command was: hledger ${query.command}`;
      view.write(shell(colors, query.title, query.kind === 'budget' ? 'No budget to compare with.' : 'hledger returned nothing to chart.'));
      host.say(`${host.name}: ${why}`);
      return;
    }

    // A click on a mark, or on a related chart, needs hledger again and therefore this side. The
    // window works out the line to ask for, with the same grammar.
    view.serve({
      async requery(line) {
        const next = build(line);
        if (next.refusal) throw new Error(next.refusal);
        const found = await ask(host, next, types);
        if (!found) throw new Error(`hledger had nothing to chart for ${next.title}`);
        return answerOf(next, found);
      },
    });
    follow(host, view, { files: forget });
    view.write(page({
      ...answerOf(query, report),
      colors,
      module: beside('chart-window.js'),
      // Every chart is drawn with D3, so the window loads one library and nothing else.
      scripts: [beside('vendor/d3/d3.min.js')],
    }));
    // Said in the terminal too: a total that left something out should not look complete.
    const mixed = leftOut(SHAPED.includes(query.kind) ? viewMore(query.kind, query.kind === 'cashflow' ? trimmed(report) : report, query.options).others || [] : report.others, report.unit, query.command);
    host.say(`${host.name}: ${summary(query, report)}, in a new window.${mixed ? ` ${mixed}` : ''}`);
  },
};

/**
 * A line after `chart`, as everything the plugin and the window need: the hledger command,
 * the window's title, the type and options that draw it, the line itself for following marks
 * and links from, and the related charts. Or a refusal that says what to type instead.
 */
export function build(args) {
  const parsed = parse(args);
  if (parsed.error) return { refusal: parsed.error, title: 'chart', options: {} };
  return {
    command: command(parsed),
    title: title(parsed),
    kind: parsed.type,
    options: parsed.options,
    args: line(parsed),
    related: related(parsed),
    parsed,
  };
}

/**
 * Read hledger's balance CSV.
 *
 * The shape is one row per account and one column per period, with a Total row:
 *
 *   "account","2024-01","2024-02"
 *   "expenses:food:coffee","0","$12.50"
 *   "Total:","$1286.40","$47.49"
 *
 * The header row is *found* rather than assumed to be first, because balancesheet,
 * incomestatement and cashflow put a title above it and section rows between, and a section
 * row has no amounts. The Total row is skipped: it is the sum of the rows, and adding it
 * would count everything twice. Returns null when there is nothing to draw. `unit` is the
 * commodity to read in, when another report has settled it.
 */
export function read(text, unit = null) {
  const rows = String(text == null ? '' : text).trim().split('\n').map(split);
  const start = rows.findIndex((cells) => (cells[0] || '').trim().toLowerCase() === 'account');
  if (start < 0) return null;

  const periods = rows[start].slice(1).map((cell) => cell.trim());
  if (periods.length === 0) return null;

  const kept = [];
  for (const cells of rows.slice(start + 1)) {
    const label = (cells[0] || '').trim();
    if (!label || /^total:?$/i.test(label)) continue;
    if (cells.length < periods.length + 1) continue;
    // A section title such as "Assets" or "Cash flows" has no amounts of its own.
    if (periods.every((_, index) => !String(cells[index + 1] || '').trim())) continue;
    kept.push({ label, cells: periods.map((_, index) => cells[index + 1]) });
  }
  if (kept.length === 0) return null;

  const { amounts, unit: found, others } = inOneCommodity(kept.flatMap((row) => row.cells), unit);
  const series = kept.map((row, index) => ({
    label: row.label,
    amounts: amounts.slice(index * periods.length, (index + 1) * periods.length),
  }));
  return { periods, series, unit: found, others };
}

/**
 * Parse the report a type asked for, and reduce it to what the chart draws.
 *
 * The balance charts read hledger's balance CSV: one row per account, one column per period,
 * and the window shapes it by the chart options. The treemap reads the tree, the calendar and
 * the waterfall the register, and the Sankey reduces a balance report to flows; aggregating
 * here means the window, the headline and the table all receive the same finished data.
 * `types` says what each account is, for the pictures of money in and out.
 */
export function parseReport(kind, text, options = {}, types = null) {
  // Played period by period, a chart keeps every period: the tree with a column each for a
  // treemap or a sunburst, the balance report itself for the rest, which the window turns into
  // frames.
  const tree = kind === 'treemap' || kind === 'sunburst' || kind === 'pack';
  if (options.animate) return tree ? readTreeSeries(text) : typed(read(text), types);
  if (tree) return readTree(text);
  if (kind === 'budget') return readBudget(text);
  if (kind === 'swarm' || kind === 'histogram') {
    const register = typed(readRegister(text), types);
    return register && register.postings.length ? register : null;
  }
  if (kind === 'calendar' || kind === 'waterfall') {
    const register = typed(readRegister(text), types);
    if (!register) return null;
    return kind === 'calendar' ? byDay(register) : waterfall(register);
  }
  if (kind === 'sankey') {
    const report = typed(read(text), types);
    return report ? flows(report) : null;
  }
  return typed(read(text), types);
}

/**
 * What the window draws from, for a line that was understood: hledger's answer, with the sides
 * its accounts are on when the picture is about money in and out, and with the period before it
 * when that was asked for. Null when there is nothing to draw.
 *
 * `types` is kept by the caller, which knows when the journal has changed.
 */
async function ask(host, query, types) {
  let report = parseReport(query.kind, await host.hledger(query.command), query.options, SIDED.includes(query.kind) ? await types() : null);
  const { total, compare } = query.options;
  if (report && (total || compare) && report.periods.length < 2) {
    throw new Error(`${compare ? '--compare' : '--total'} needs more than one period: give a longer period, or a shorter interval such as -M.`);
  }
  if (report && compare) {
    const then = earlier(query.parsed, report.periods);
    if (then.error) throw new Error(then.error);
    report = withBefore(report, read(await host.hledger(then.command), report.unit), then);
  }
  return report;
}

/** The accounts' types, asked for once and again after `forget`. */
function typesOf(host) {
  let known = null;
  return {
    types: () => (known = known || host.hledger('accounts --types').then(accountTypes)),
    forget: () => { known = null; },
  };
}

/** What a window needs to draw a chart, from a line and its report. */
function answerOf(query, report) {
  return { report, command: query.command, options: query.options, kind: query.kind, title: query.title, args: query.args, related: query.related };
}

/** One line for the terminal, so the window is not the only place the answer lives. */
function summary(query, report) {
  // The shaped charts already have a sentence for their data; using it keeps the terminal and
  // the window saying the same thing.
  if (SHAPED.includes(query.kind)) return `${query.kind}, ${viewMore(query.kind, query.kind === 'cashflow' ? trimmed(report) : report, query.options).sub}`;
  if (query.options.animate) {
    return `${query.kind}, played over ${counted(report.periods.length, 'period')}, ${report.periods[0]} to ${report.periods[report.periods.length - 1]}`;
  }
  // Sparklines read a balance report, which the window shapes, so they are summed up as one.
  if (isCustom(query.kind) && query.kind !== 'multiples') return `${query.kind}, ${headlineFor(query.kind, report)}`;
  // Said of the numbers as the chart shows them: an inverted running total is summed up as
  // one, not as the raw report the window reshaped.
  const shown = shape(trimmed(report), query.options);
  const unit = shown.unit;
  const accounts = counted(shown.series.length, 'account');
  if (shown.periods.length > 1) {
    const first = periodTotal(shown, 0).value;
    const last = periodTotal(shown, shown.periods.length - 1).value;
    const change = last - first;
    return `${query.kind} of ${accounts} over ${shown.periods.length} periods, the last ${
      format({ value: last, ...unit })}, ${change >= 0 ? 'up' : 'down'} ${format({ value: Math.abs(change), ...unit })}`;
  }
  const biggest = shown.series
    .map((series) => ({ label: series.label, amount: series.amounts[0] }))
    .sort((left, right) => Math.abs(right.amount.value) - Math.abs(left.amount.value))[0];
  return `${query.kind} of ${accounts}, the largest ${format(biggest.amount)} in ${biggest.label}`;
}
