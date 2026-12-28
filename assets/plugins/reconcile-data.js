/**
 * Reconciling one account against a statement: the pure half.
 *
 * Everything here is data in and data out, so all of it is checked in node:
 *
 *   readPrint(json, account)    the postings to reconcile, from `print -O json`
 *   standings(text, accounts)   which accounts need reconciling, from `print -x`
 *   summarize(state)            opening, ticked, expected, statement and the difference
 *   hints(postings, difference) where a difference is likely to come from
 *   plan(...)                   the exact text changes that record the result
 *
 * Only standard hledger is written: a posting's own status mark (`*` when ticked, none when
 * not), and an assertion-only transaction appended to the end of the file. Nothing invented,
 * no tags, no comment formats.
 *
 * Amounts are counted in whole minor units (integers) at the commodity's precision, so a
 * total of ten thousand postings is exact; floating point would drift by a rupiah.
 */

// ---------------------------------------------------------------- amounts

/** A JSON amount's quantity, exactly: mantissa and decimal places. */
export function quantityOf(amount) {
  const quantity = amount.aquantity || {};
  return { mantissa: Number(quantity.decimalMantissa || 0), places: Number(quantity.decimalPlaces || 0) };
}

/** A quantity in minor units at `precision` places, rounded half away from zero. */
export function toMinor({ mantissa, places }, precision) {
  if (places === precision) return mantissa;
  if (places < precision) return mantissa * 10 ** (precision - places);
  const scale = 10 ** (places - precision);
  return Math.sign(mantissa) * Math.round(Math.abs(mantissa) / scale);
}

/** How a commodity is written, from hledger's own style for it. */
export function styleOf(amount, fallbackPrecision = 2) {
  const style = amount && amount.astyle ? amount.astyle : {};
  return {
    commodity: amount ? amount.acommodity : '',
    side: style.ascommodityside === 'L' ? 'L' : 'R',
    spaced: style.ascommodityspaced !== false,
    decimal: style.asdecimalmark || '.',
    precision: Number.isInteger(style.asprecision) ? style.asprecision : fallbackPrecision,
  };
}

/**
 * The decimal places an amount needs to be written exactly. hledger's style for a commodity can
 * have fewer than an amount in it was written with. Past ten places it is the tail of a
 * division, which nobody typed.
 */
function placesOf(amount) {
  let { mantissa, places } = quantityOf(amount);
  while (places > 0 && mantissa % 10 === 0) {
    mantissa /= 10;
    places -= 1;
  }
  return Math.min(places, 10);
}

/** The style that writes this one amount exactly. */
export function exactStyle(amount) {
  const style = styleOf(amount);
  return { ...style, precision: Math.max(style.precision, placesOf(amount)) };
}

/** A sum of minor units without the dust floating point leaves on one typed with extra places. */
const settled = (minor) => (minor == null || Number.isInteger(minor) ? minor : Number(minor.toFixed(8)));

/**
 * Minor units and the style to write them in. A figure typed with more places than the
 * commodity has is not a whole number of minor units, and is written with the places it needs.
 */
function exactly(minor, style) {
  const [whole, extra = ''] = Math.abs(minor).toFixed(8).replace(/\.?0+$/, '').split('.');
  return Number.isInteger(minor) ? { digits: String(Math.abs(minor)), style } : { digits: `${whole}${extra}`, style: { ...style, precision: style.precision + extra.length } };
}

/** The same amount counted in the units of another precision. */
export function rescale(minor, from, to) {
  return minor == null || from === to ? minor : settled(minor * 10 ** (to - from));
}

/** A commodity symbol as hledger reads it: bare when it can be, quoted when it cannot. */
function symbol(commodity) {
  if (!commodity) return '';
  return /^[^\s\d.,;:"'@*()[\]{}=+\-0-9]+$/u.test(commodity) ? commodity : `"${commodity}"`;
}

/**
 * An amount for the journal: no digit grouping, the commodity's decimal mark and precision.
 * Grouping is not safe to write: in a journal without a commodity directive hledger reads
 * `970,000 IDR` as 970.000, and an assertion written that way fails.
 */
export function journalAmount(minor, given) {
  const negative = minor < 0;
  const { digits: plain, style } = exactly(minor, given);
  const digits = plain.padStart(style.precision + 1, '0');
  const whole = style.precision ? digits.slice(0, -style.precision) : digits;
  const fraction = style.precision ? `${style.decimal}${digits.slice(-style.precision)}` : '';
  const number = `${negative ? '-' : ''}${whole}${fraction}`;
  const name = symbol(style.commodity);
  if (!name) return number;
  const gap = style.spaced ? ' ' : '';
  return style.side === 'L' ? `${name}${gap}${number}` : `${number}${gap}${name}`;
}

/** An amount for reading: grouped, with its commodity, as the window shows it. */
export function readable(minor, given) {
  const negative = minor < 0;
  const { digits: plain, style } = exactly(minor, given);
  const digits = plain.padStart(style.precision + 1, '0');
  const whole = (style.precision ? digits.slice(0, -style.precision) : digits).replace(/\B(?=(\d{3})+(?!\d))/g, style.decimal === ',' ? '.' : ',');
  const fraction = style.precision ? `${style.decimal}${digits.slice(-style.precision)}` : '';
  const number = `${negative ? '-' : ''}${whole}${fraction}`;
  if (!style.commodity) return number;
  const gap = style.spaced ? ' ' : '';
  return style.side === 'L' ? `${style.commodity}${gap}${number}` : `${number}${gap}${style.commodity}`;
}

/**
 * What a person types as a statement balance, in minor units, or null. Grouping and a
 * commodity are allowed; which of `.` and `,` is the decimal mark is the commodity's, unless
 * the number makes it plain (`1.234.567,89`). Places the commodity does not have are kept as a
 * fraction of a minor unit: dropping them would call two different balances the same.
 */
export function parseInput(text, style) {
  let raw = String(text == null ? '' : text).replace(/[^\d.,\-−]/g, '').replace('−', '-');
  if (!/\d/.test(raw)) return null;
  const negative = raw.startsWith('-');
  raw = raw.replace(/-/g, '');
  let decimal = style.decimal;
  const lastDot = raw.lastIndexOf('.');
  const lastComma = raw.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) decimal = lastDot > lastComma ? '.' : ',';
  const group = decimal === '.' ? ',' : '.';
  const parts = raw.split(group).join('').split(decimal);
  if (parts.length > 2) return null;
  const whole = parts[0] || '0';
  const fraction = (parts[1] || '').padEnd(style.precision, '0');
  const minor = Number(`${whole}${fraction.slice(0, style.precision)}.${fraction.slice(style.precision) || 0}`);
  if (!Number.isFinite(minor)) return null;
  return negative ? -minor : minor;
}

// ---------------------------------------------------------------- reading the journal

/** A posting's account, and whether a posting line names it: virtual postings are in brackets. */
function accountOn(line) {
  const match = /^[ \t]+(?:([*!])[ \t]*)?([([]?)(.+?)([)\]]?)(?:\t| {2,}|$)/.exec(line);
  if (!match) return null;
  return { mark: match[1] || '', account: match[3].trim() };
}

/**
 * What a line is against: the other accounts first, then the postings this account also has
 * in the same transaction.
 *
 * A second posting to the same account reads as a duplicate of the first: same date, same
 * description, same other accounts, and only the amount telling them apart, which is not
 * where the eye goes. Saying "also this, and that, on this account" instead of repeating the
 * account name says which of the two the line is, without a run of identical names.
 */
function againstLine(transaction, posting, commodity) {
  const others = transaction.tpostings.filter(
    (other) => other !== posting && other.paccount !== posting.paccount,
  );
  const siblings = transaction.tpostings.filter(
    (other) => other !== posting && other.paccount === posting.paccount,
  );
  const parts = others.map((other) => other.paccount);
  const amounts = siblings.map((other) => siblingAmount(other, commodity)).filter(Boolean);
  if (amounts.length) parts.push(`also ${amounts.join(' and ')} on this account`);
  return parts.join(' \u00b7 ');
}

/**
 * A sibling posting's amount, bare when it is in the commodity this window counts, which the
 * column header already names, and with its own commodity when it is not.
 */
function siblingAmount(other, commodity) {
  const own = (other.pamount || [])[0];
  if (!own) return '';
  const style = exactStyle(own);
  const minor = toMinor(quantityOf(own), style.precision);
  return readable(minor, style.commodity === commodity ? { ...style, commodity: '' } : style);
}

/** Whether an account is the one asked for, or under it when `inclusive`. */
function belongs(name, account, inclusive) {
  return name === account || (inclusive && name.startsWith(`${account}:`));
}

/**
 * Whether an assertion proves the balance a reconciliation of `account` counts. With
 * subaccounts that is the balance including theirs, which only `=*` on the account itself says.
 */
function provesBalance(name, withSubaccounts, account, inclusive) {
  return name === account && (!inclusive || Boolean(withSubaccounts));
}

/** What a commodity is called in an amount as hledger prints it. */
function commodityIn(text) {
  const quoted = /"([^"]*)"/.exec(text);
  return quoted ? quoted[1] : text.replace(/[\d\s.,+-]/g, '');
}

/**
 * Where each account stands, from `print -x` as text, which hledger writes several times faster
 * than JSON: when its balance was last asserted, and what has not been cleared since. The ones
 * that have waited longest come first. An account is counted the way opening it counts it: with
 * its subaccounts, in the commodity most of its postings are in.
 */
export function standings(text, accounts) {
  const states = new Map(accounts.map((account) => [account, {
    account, inclusive: accounts.some((name) => name.startsWith(`${account}:`)), counts: new Map(), asserted: new Map(), open: [],
  }]));
  let header = null;
  for (const line of String(text || '').split('\n')) {
    if (!/^[ \t]/.test(line)) {
      header = parseHeader(line);
      continue;
    }
    const parts = header && !line.trim().startsWith(';') ? parsePosting(line) : null;
    if (!parts || !parts.account) continue;
    const [, written, sign, asserted] = /^(.*?)(?:\s*(==?\*?)\s*(.*))?$/.exec(parts.amount);
    const commodity = commodityIn(written.split('@')[0]);
    const cleared = (parts.mark || header.status.trim()) === '*';
    for (let name = parts.account; name; name = name.slice(0, Math.max(0, name.lastIndexOf(':')))) {
      const state = states.get(name);
      if (!state || (name !== parts.account && !state.inclusive)) continue;
      state.counts.set(commodity, (state.counts.get(commodity) || 0) + 1);
      if (sign && provesBalance(parts.account, sign.endsWith('*'), name, state.inclusive)) {
        // Lines in every commodity are listed together, so an assertion in one passes them all.
        state.asserted.set(commodityIn(asserted.split('@')[0]), { date: header.date, passed: state.open.length });
      } else if (!cleared) state.open.push(header.date);
    }
  }
  const out = [];
  for (const { account, counts, asserted, open } of states.values()) {
    if (!counts.size) continue;
    const [commodity] = [...counts].reduce((best, entry) => (entry[1] > best[1] ? entry : best));
    const proven = asserted.get(commodity) || { date: null, passed: 0 };
    const waiting = open.slice(proven.passed);
    out.push({ account, commodity, asserted: proven.date, uncleared: waiting.length, oldest: waiting[0] || null });
  }
  const order = (entry) => `${entry.uncleared ? 0 : 1}${entry.asserted || ''}`;
  return out.sort((left, right) => (order(left) < order(right) ? -1 : order(left) > order(right) ? 1 : left.account < right.account ? -1 : 1));
}

/**
 * The postings to reconcile, from hledger's `print -O json` of the account.
 *
 * Of the account's commodity (the one most of its postings are in, or `wanted`), every posting
 * after the last balance assertion on it, which is the point already proven and the opening
 * balance. Each posting carries where it is written (file, the transaction's lines, and which
 * of the account's postings in it it is), its own status mark, and what it is against.
 *
 * `earlier` is what a previous read of the whole account found, when `transactions` are only
 * those since its last assertion: how the commodity is written, and what else the account holds.
 */
export function readPrint(transactions, account, { inclusive = false, wanted = null, earlier = null } = {}) {
  const found = [];
  const counts = new Map();
  for (const transaction of transactions) {
    const seen = new Map();
    transaction.tpostings.forEach((posting) => {
      if (!belongs(posting.paccount, account, inclusive)) return;
      const occurrence = seen.get(posting.paccount) || 0;
      seen.set(posting.paccount, occurrence + 1);
      for (const amount of posting.pamount || []) {
        counts.set(amount.acommodity, (counts.get(amount.acommodity) || 0) + 1);
      }
      found.push({ transaction, posting, occurrence });
    });
  }
  if (!found.length) return null;
  let commodity = wanted;
  if (commodity == null) {
    let best = -1;
    for (const [name, count] of counts) if (count > best) { best = count; commodity = name; }
  }
  const amounts = found.flatMap(({ posting }) => [...(posting.pamount || []), ...(posting.pbalanceassertion ? [posting.pbalanceassertion.baamount] : [])])
    .filter((amount) => amount && amount.acommodity === commodity);
  const style = earlier ? { ...earlier.style } : styleOf(amounts[0] || { acommodity: commodity });
  // As many places as the most exact amount has: one rounded to fewer would leave a balance
  // that is out by the rounding, and an assertion hledger refuses.
  style.precision = amounts.reduce((most, amount) => Math.max(most, placesOf(amount)), style.precision);
  // A posting with no commodity (a bare number, or one hledger could not name) is not another
  // commodity worth reporting: naming it would print an empty name in the window's summary.
  const others = [...new Set([...(earlier ? earlier.others : []), ...counts.keys()])].filter((name) => name && name !== commodity).sort();

  const rows = [];
  let start = null;
  for (const { transaction, posting, occurrence } of found) {
    const amount = (posting.pamount || []).find((entry) => entry.acommodity === commodity);
    // The posting's own amount, whatever commodity it is in. A line in another commodity is
    // still a line on the statement and still belongs to this account, so it is shown; it is
    // simply not added to a balance in this one, which no arithmetic can do honestly.
    const own = (posting.pamount || [])[0];
    const assertion = posting.pbalanceassertion;
    const asserts = assertion && assertion.baamount && assertion.baamount.acommodity === commodity;
    const proves = asserts && provesBalance(posting.paccount, assertion.bainclusive, account, inclusive);
    // Only a posting with nothing to say at all is dropped. Dropping the others hid real lines
    // from the person reconciling the statement, who then could not tick them.
    if (!amount && !asserts && !own) continue;
    // How a line in another commodity is written, for the window to show instead of a number
    // in this one. It is never converted: print output has no rate to convert with.
    const stated = amount || !own || !own.acommodity ? null : exactStyle(own);
    const positions = transaction.tsourcepos || [];
    const file = String((positions[0] || {}).sourceName || '').replace(/^\/+/, '');
    // A transaction of two postings in one commodity, with no costs, is one whose amounts and
    // other account can be edited and stay balanced: the other side is the same amount, negated.
    const simple = transaction.tpostings.length === 2
      && transaction.tpostings.every((entry) => (entry.pamount || []).length === 1 && entry.pamount[0].acommodity === commodity && !entry.pamount[0].acost)
      && !transaction.tpostings.some((entry) => (entry.ptags || []).some(([name]) => /generated-posting/.test(name)));
    const otherPosting = transaction.tpostings.find((entry) => entry !== posting);
    const row = {
      id: `${transaction.tindex}:${posting.paccount}:${occurrence}`,
      date: posting.pdate || transaction.tdate,
      description: transaction.tdescription,
      account: posting.paccount,
      against: againstLine(transaction, posting, commodity),
      amount: amount ? toMinor(quantityOf(amount), style.precision) : 0,
      // Whether this line belongs in the arithmetic of this commodity. A line in another
      // commodity adds nothing, and `stated` is what it says instead of a number here.
      counted: Boolean(amount),
      stated: stated ? { commodity: stated.commodity, minor: toMinor(quantityOf(own), stated.precision), style: stated } : null,
      // A bracketed posting: hledger keeps it out of the transaction's balance check but
      // counts it in the account's balance all the same, so it is listed and counted here
      // too, marked, because it is not a movement the statement would show.
      virtual: posting.preal === 'VirtualPosting' || posting.preal === 'BalancedVirtualPosting',
      // A posting is cleared by its own mark, or by its transaction's when it says nothing
      // of its own: hledger's rule, not a choice — a journal whose transactions are marked
      // is listed in full by `register --cleared` and not at all by `--uncleared`. One that
      // marks itself keeps its answer, so a half-reconciled transaction still reads right.
      status: posting.pstatus && posting.pstatus !== 'Unmarked'
        ? posting.pstatus
        : (transaction.tstatus || 'Unmarked'),
      // The mark on the transaction line itself, which is what transaction-level marking writes.
      transactionMark: transaction.tstatus || 'Unmarked',
      // Whether this posting carries a mark of its own, or only inherits its transaction's.
      // Un-ticking one that only inherited needs a mark of its own to say so.
      ownMark: Boolean(posting.pstatus && posting.pstatus !== 'Unmarked'),
      generated: (posting.ptags || []).some(([name]) => name === '_generated-posting' || name === 'generated-posting'),
      ownDate: Boolean(posting.pdate),
      simple,
      other: simple && otherPosting ? otherPosting.paccount : null,
      where: { file, first: (positions[0] || {}).sourceLine || 0, last: (positions[1] || positions[0] || {}).sourceLine || 0, occurrence },
    };
    if (proves) {
      // The last assertion seen so far is the opening balance; everything before it is proven.
      start = { date: row.date, since: transaction.tdate, balance: toMinor(quantityOf(assertion.baamount), style.precision), description: row.description };
      rows.length = 0;
      continue;
    }
    // An assertion of a subaccount's own balance, with no money moved, is no line of a statement.
    if (asserts && row.amount === 0) continue;
    rows.push(row);
  }
  return { account, inclusive, commodity, style, others, start, rows };
}

/**
 * A file's lines without their line breaks, and each line's own break beside it.
 *
 * hledger reads CRLF and LF alike, and a journal can hold both, so what a change does not
 * touch has to keep the break it had.
 */
export function cutLines(text) {
  const lines = String(text).split('\n');
  const breaks = lines.map((line, at) => (at === lines.length - 1 ? '' : line.endsWith('\r') ? '\r\n' : '\n'));
  return { lines: lines.map((line, at) => (breaks[at] === '\r\n' ? line.slice(0, -1) : line)), breaks };
}

/** The break most of a file's lines end with, for the lines added to it. */
function usualBreak(breaks) {
  return breaks.filter((end) => end === '\r\n').length > breaks.length / 2 ? '\r\n' : '\n';
}

/** Put lines back together with their breaks. */
export function joinLines(lines, breaks) {
  const usual = usualBreak(breaks);
  return lines.map((line, at) => (at === lines.length - 1 ? line : `${line}${breaks[at] || usual}`)).join('');
}

// Cutting a row's text splits the file it comes from, and one read cuts every row's text from
// the same one or two files: splitting a large journal per row would cost more than every run
// of hledger the window makes. So the last few are kept split; past four the whole cache goes.
const split = new Map();

/**
 * A row's transaction text, as written: the lines hledger said the transaction is on, out of
 * the file's whole text, with the whitespace after its last line gone. This is what the window's
 * editor starts a change from and what a change finds its transaction by, so it belongs with the
 * row's identity — `where.first` and `where.last` — rather than being sliced anywhere else.
 */
export function textOf(row, fileText) {
  if (!split.has(fileText)) {
    if (split.size >= 4) split.clear();
    split.set(fileText, cutLines(fileText).lines);
  }
  const lines = split.get(fileText);
  return lines.slice(row.where.first - 1, Math.max(row.where.last - 1, row.where.first)).join('\n').replace(/\s+$/, '');
}

// ---------------------------------------------------------------- the arithmetic

/**
 * The rows as hledger orders them, with their edits applied and new ones added: by date, then
 * in file order, with a new posting after the posting it was added beside, or after the day's
 * others. Each row gets `balance`, the account's balance after it, which is what a statement
 * prints beside each line and what a balance assertion on that posting would assert.
 *
 * An edit is the transaction's whole text, written by hand. Its postings to the account are one
 * row, read from the text; an emptied text is a deleted transaction, and its rows go. When the
 * account's amount cannot be worked out from the text alone, it is null, and so is every balance
 * after it, until hledger has read it.
 */
export function ordered(data, { edits = {}, inserts = [], moved = {} } = {}) {
  const rows = [];
  // Which transactions an edit speaks for, found once rather than per row: a transaction with
  // two postings to the account would otherwise rescan every row to find its sibling.
  const edited = new Set();
  for (const row of data.rows) {
    if (edits[row.id] && edits[row.id].text != null) edited.add(transactionOf(row));
  }
  data.rows.forEach((row, at) => {
    const edit = edits[row.id];
    if (edit && edit.text != null) {
      if (!edit.text.trim()) return;
      const read = readTransaction(edit.text, data.account, data.style, data.inclusive);
      rows.push({ ...row, date: read.date || row.date, description: read.description != null ? read.description : row.description, against: read.against, amount: read.amount, at, edited: true, unknown: read.amount == null, counted: true, stated: null });
      return;
    }
    // A transaction edited through another of its rows is that row now.
    if (edited.has(transactionOf(row))) return;
    rows.push({ ...row, at, edited: false });
  });
  // Where each new transaction goes is decided against the journal as it is, the same way the
  // file is written (see placement), so the list and the file agree before anything is written.
  const base = inserts.length ? ordered(data, { edits, moved }) : [];
  inserts.forEach((insert, at) => {
    const read = readTransaction(insert.text || '', data.account, data.style, data.inclusive);
    const date = read.date || insert.date;
    const place = placement(base, { anchor: insert.after, date });
    const index = place ? data.rows.findIndex((row) => row.id === place.id) : -1;
    rows.push({
      id: insert.id, date, description: read.description || '', account: data.account, against: read.against,
      // Written by hand in this window, in this account's commodity or worked out in it: it is
      // counted. An amount that cannot be read shows "?" and says why under the editor.
      amount: read.amount, unknown: read.amount == null, counted: true, stated: null, status: 'Unmarked', inserted: true,
      at: index < 0 ? data.rows.length + at : index + (place.side === 'after' ? 0.5 : -0.5) + at / 1000,
      where: { file: insert.file || null, first: 0, last: 0, occurrence: 0 },
    });
  });
  // A moved transaction is shown on the date it was dragged to. A transaction may have several
  // rows on this account, so the date is resolved per transaction: whichever of its rows was
  // moved, they all go with it, and they keep their identity so ticks and edits follow.
  const movedTo = new Map();
  for (const row of data.rows) {
    if (moved[row.id]) movedTo.set(transactionOf(row), moved[row.id]);
  }
  for (const row of rows) {
    const date = movedTo.get(transactionOf(row));
    if (date) row.date = date;
  }
  rows.sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : left.at - right.at));
  let balance = data.start ? data.start.balance : 0;
  for (const row of rows) {
    balance = balance == null || row.amount == null ? null : settled(balance + row.amount);
    row.balance = balance;
  }
  return rows;
}

/**
 * Where a new transaction dated `date` goes, as `{ id, side }`: before or after the transaction
 * of row `id`, or null for the end of the file. `rows` are the account's rows in hledger's order.
 *
 * hledger lists by date, and a day's transactions in file order, so the file position is what
 * puts a new line where it was asked for. With an `anchor` (the row it was inserted after):
 *
 *   dated like the anchor            right after the anchor's transaction;
 *   later, with rows on that date    just before the first of them that follows the anchor, so
 *   after the anchor                 it is the first of its day after the anchor, in the file too.
 *
 * Otherwise, and with no anchor, it goes after the last row dated on or before it, which is
 * where the list puts it, else before the first row, else at the end of the file. An anchor
 * dated after the new line cannot be what precedes it, so it is placed the same way.
 * Rows that hledger generated have no lines to stand beside and are skipped.
 */
export function placement(rows, { anchor = null, date } = {}) {
  const real = rows.filter((row) => !row.generated && !row.inserted && row.where && row.where.first);
  const at = anchor == null ? -1 : real.findIndex((row) => row.id === anchor);
  if (at >= 0 && real[at].date <= date) {
    const here = real[at];
    if (here.date === date) return { id: here.id, side: 'after' };
    const next = real.slice(at + 1).find((row) => row.date === date && transactionOf(row) !== transactionOf(here));
    if (next) return { id: next.id, side: 'before' };
  }
  const before = real.filter((row) => row.date <= date);
  if (before.length) return { id: before[before.length - 1].id, side: 'after' };
  return real.length ? { id: real[0].id, side: 'before' } : null;
}

/**
 * What a window knows of a row, sent with a change so the plugin can find the same transaction
 * in the file as it is by then: where it was, and exactly what it said.
 */
export function snapshot(row) {
  return { file: row.where.file, first: row.where.first, text: row.text == null ? null : row.text, account: row.account, occurrence: row.where.occurrence, date: row.date, description: row.description };
}

/**
 * Which row of a re-read journal each row of the old one is now, as a Map of old id to new id.
 *
 * Row ids are positions in hledger's print, so any line added or moved renames every row after
 * it. A row is the same row when it is the same posting of the same transaction text, nearest
 * where it was (an edit elsewhere moved it); failing that, the posting at the same place (its
 * own transaction's text changed: a tick, a date, an edit). Each new row is claimed once.
 */
export function carry(oldRows, newRows) {
  const map = new Map();
  const used = new Set();
  const key = (row) => `${row.where.file}|${row.account}|${row.where.occurrence}`;
  const text = (row) => String(row.text == null ? '' : row.text).replace(/\s+$/, '');
  const byKey = new Map();
  for (const row of newRows) {
    if (!byKey.has(key(row))) byKey.set(key(row), []);
    byKey.get(key(row)).push(row);
  }
  const claim = (old, test, nearest = false) => {
    const choices = (byKey.get(key(old)) || []).filter((row) => !used.has(row.id) && test(row));
    if (!choices.length) return;
    const best = nearest
      ? choices.reduce((a, b) => (Math.abs(b.where.first - old.where.first) < Math.abs(a.where.first - old.where.first) ? b : a))
      : choices[0];
    map.set(old.id, best.id);
    used.add(best.id);
  };
  for (const old of oldRows) claim(old, (row) => row.where.first === old.where.first && text(row) === text(old));
  for (const old of oldRows) if (!map.has(old.id)) claim(old, (row) => text(row) === text(old), true);
  for (const old of oldRows) if (!map.has(old.id)) claim(old, (row) => row.where.first === old.where.first);
  return map;
}

/**
 * Where moving a row up or down within its day puts it, as `{ to: { id, side } }`, or why it
 * cannot move as `{ refused }`. A day's order in hledger is file order, so the row's transaction
 * goes in front of the previous transaction of that day, or after the next one. A transaction's
 * own rows (two postings to this account) move together and are not each other's neighbours.
 */
export function neighbour(rows, id, direction) {
  const at = rows.findIndex((row) => row.id === id);
  if (at < 0) return { refused: 'that line is not in this list any more' };
  const row = rows[at];
  const step = direction === 'down' ? 1 : -1;
  let next = null;
  for (let index = at + step; index >= 0 && index < rows.length; index += step) {
    if (rows[index].date !== row.date) break;
    if (transactionOf(rows[index]) !== transactionOf(row)) { next = rows[index]; break; }
  }
  if (!next) return { refused: `it is already the ${step > 0 ? 'last' : 'first'} of ${row.date}` };
  if (row.generated || next.generated) return { refused: 'a transaction generated by a rule has no place in the file to move' };
  if (next.where.file !== row.where.file) return { refused: `the one next to it is in ${next.where.file}, and a day's order across files is the order they are included in` };
  return { to: { id: next.id, side: step > 0 ? 'after' : 'before' } };
}

/**
 * A transaction's text with the posting on line `at` moved to `account`. The account name is
 * all that changes: its mark, brackets, amount and comment stay, and the amount keeps its right
 * edge so a column of amounts stays one.
 */
export function moveAccount(text, at, account) {
  const lines = String(text).split('\n');
  const parts = lines[at] != null && /^[ \t]/.test(lines[at]) ? parsePosting(lines[at]) : null;
  if (!parts) return null;
  const end = parts.amount ? lines[at].indexOf(parts.amount) + parts.amount.length : 0;
  lines[at] = formatPosting({ ...parts, account }, end, parts);
  return lines.join('\n');
}

/**
 * Why `date` is not a date this account's transactions can be moved to, or null if it is.
 *
 * A move rewrites a transaction's date, so it can put a posting anywhere in time. Before the
 * point the account's balance was last asserted is the one place it must not go: the assertion
 * says what the balance was on that day, and a posting dated before it would be a posting the
 * assertion failed to count, so the running balances and the Finish arithmetic would disagree
 * with the window. Later is allowed. A date after the statement date is simply not counted until
 * the statement date moves past it, which the window already says, and a date in the future is a
 * transaction hledger is happy to hold.
 */
export function moveRefusal(data, date) {
  const start = data.start ? data.start.date : null;
  if (start && date < start) return `before ${start}, where this account is already asserted`;
  return null;
}

/** Set or clear the mark on a transaction's own first line, keeping the rest of it. */
export function markTransaction(line, mark) {
  const header = parseHeader(line);
  if (!header) return line;
  return formatHeader({ ...header, status: mark ? ` ${mark}` : '' });
}

/**
 * Which style a journal is kept in, from the marks it already carries.
 *
 * Recent postings only, because a journal can be converted from one style to the other and what
 * matters is how it is written now. A row that is cleared by its transaction and carries no mark
 * of its own points at transaction-level marking; one that carries its own mark points at
 * posting-level. With nothing cleared there is no evidence, so the older behaviour is kept.
 */
export function inferStyle(rows, limit = 60) {
  const recent = rows.slice(-limit).filter((row) => row.status === 'Cleared' || row.status === 'Pending');
  if (!recent.length) return 'posting';
  const own = recent.filter((row) => row.ownMark).length;
  return own * 2 < recent.length ? 'transaction' : 'posting';
}

/** Which transaction a row is in: its file and first line. */
function transactionOf(row) {
  return `${row.where.file}:${row.where.first}`;
}

/**
 * An amount as written in a journal, in the reconciled commodity's minor units, or null if it
 * is in another commodity or cannot be read. A cost (`@`) and an assertion (`=`) are not part of
 * the amount.
 */
export function readAmount(text, style) {
  const parts = amountParts(text);
  if (!parts) return null;
  // A bare number is this account's commodity. hledger reads it as one only with a default
  // commodity directive, so a bare number the window reads this way is written with its
  // commodity (see fillCommodity), and the file then says what the window showed.
  if (parts.commodity && parts.commodity !== (style.commodity || '')) return null;
  const minor = parseInput(parts.number, style);
  if (minor == null) return null;
  return parts.negative ? -minor : minor;
}

/** An amount's sign, commodity and digits as written, or null if it is not one amount. */
function amountParts(text) {
  const plain = String(text).split(/\s=|^=/)[0].split('@')[0].trim();
  if (!plain) return null;
  const match = /^(-?)\s*([^\d\s.,+-][^\d\s-]*?|"[^"]+")?\s*(-?)\s*([\d][\d.,]*)\s*([^\d\s.,][^\s]*|"[^"]+")?$/.exec(plain);
  if (!match) return null;
  return { negative: match[1] === '-' || match[3] === '-', commodity: (match[2] || match[5] || '').replace(/^"|"$/g, ''), number: match[4] };
}

/**
 * A transaction's text with each bare number given this account's commodity, so hledger reads
 * the amount the window showed. Only lines that are not in `original` are touched: a line the
 * person did not write keeps exactly what the journal already had, commodity or none.
 */
export function fillCommodity(text, style, original = '') {
  if (!style.commodity) return text;
  const kept = original instanceof Set ? original : new Set(String(original || '').split('\n'));
  return String(text).split('\n').map((line) => {
    if (kept.has(line) || !/^[ \t]/.test(line) || line.trim().startsWith(';')) return line;
    const parts = parsePosting(line);
    if (!parts || !parts.amount || /^=/.test(parts.amount) || /@/.test(parts.amount)) return line;
    const amount = amountParts(parts.amount);
    if (!amount || amount.commodity) return line;
    const assertion = /\s(=\*?)\s*(.*)$/.exec(parts.amount);
    const number = parts.amount.slice(0, assertion ? assertion.index : undefined).trim();
    let asserted = '';
    if (assertion) {
      const balance = amountParts(assertion[2]);
      asserted = ` ${assertion[1]} ${balance && !balance.commodity ? withSymbol(assertion[2].trim(), style) : assertion[2].trim()}`;
    }
    // The amount keeps its right edge, so a column of right-aligned amounts stays one.
    const end = line.indexOf(parts.amount) + parts.amount.length;
    return formatPosting({ ...parts, amount: `${withSymbol(number, style)}${asserted}` }, end, parts);
  }).join('\n');
}

/**
 * A whole file, as edited, with the bare numbers typed into this account's transactions given
 * its commodity, the way a single transaction's are (fillCommodity). Only transactions that post
 * to the account and have a line `before` did not have are looked at, so the rest of the file,
 * and every line the person did not type, is written exactly as it was.
 */
export function fillCommodityIn(text, before, account, style, inclusive = false) {
  if (!style.commodity) return text;
  const kept = new Set(String(before || '').split('\n'));
  const lines = String(text).split('\n');
  const out = [];
  for (let at = 0; at < lines.length;) {
    if (!/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(lines[at])) { out.push(lines[at]); at += 1; continue; }
    let end = at + 1;
    while (end < lines.length && /^[ \t]/.test(lines[end]) && lines[end].trim() !== '') end += 1;
    const block = lines.slice(at, end);
    const fresh = block.some((line) => !kept.has(line));
    const text = block.join('\n');
    out.push(...(fresh && readTransaction(text, account, style, inclusive).touches ? fillCommodity(text, style, kept).split('\n') : block));
    at = end;
  }
  return out.join('\n');
}

/** A bare number as written, with the commodity on the side hledger's style puts it. */
function withSymbol(number, style) {
  const name = symbol(style.commodity);
  const gap = style.spaced ? ' ' : '';
  if (style.side !== 'L') return `${number}${gap}${name}`;
  return number.startsWith('-') ? `-${name}${gap}${number.slice(1)}` : `${name}${gap}${number}`;
}

/**
 * What a transaction written by hand means for the account, without hledger: its date and
 * description, the other accounts, and the sum of its postings to the account. An amount left
 * out is worked out as hledger does, when it is the only one and the rest are in the account's
 * commodity; anything more (costs, several commodities, two amounts left out) is `null`, for
 * hledger to read on Save. `values` is each account posting's amount, written or worked out.
 */
export function readTransaction(text, account, style, inclusive = false) {
  const lines = String(text || '').split('\n');
  const headerAt = lines.findIndex((line) => line.trim() && !/^[;#*]/.test(line.trim()));
  const header = headerAt >= 0 ? parseHeader(lines[headerAt]) : null;
  const postings = [];
  for (const line of lines.slice(headerAt + 1)) {
    if (!/^[ \t]/.test(line) || line.trim().startsWith(';')) continue;
    const parts = parsePosting(line);
    if (!parts) continue;
    // Both brackets keep a posting out of the transaction's balance check: (...) is virtual and
    // [...] is balanced virtual, and hledger weighs neither when deciding whether the
    // transaction balances or what a blank amount must be. Treating [...] as a real posting
    // worked out blank amounts from it, which hledger does not.
    const virtual = parts.open === '(' || parts.open === '[';
    postings.push({ account: parts.account, written: Boolean(parts.amount && !/^=/.test(parts.amount)), value: parts.amount && !/^=/.test(parts.amount) ? readAmount(parts.amount, style) : null, virtual, raw: parts.amount });
  }
  const ours = postings.filter((posting) => belongs(posting.account, account, inclusive));
  const against = postings.filter((posting) => !belongs(posting.account, account, inclusive)).map((posting) => posting.account).join(', ');
  const balancing = postings.filter((posting) => !posting.virtual);
  const blanks = balancing.filter((posting) => !posting.written);
  const readable = balancing.filter((posting) => posting.written).every((posting) => posting.value != null);
  const values = ours.map((posting) => {
    if (posting.written) return posting.value;
    if (blanks.length !== 1 || !readable) return null;
    return -balancing.filter((other) => other.written).reduce((sum, other) => sum + other.value, 0);
  });
  const amount = !header || values.some((value) => value == null) ? null : values.reduce((sum, value) => sum + value, 0);
  // With every amount written and readable, they must add up to nothing, or hledger refuses it.
  const off = !blanks.length && readable && balancing.length ? settled(balancing.reduce((sum, posting) => sum + posting.value, 0)) : 0;
  return { date: header ? header.date : null, description: header ? header.description : null, against, amount, values, touches: ours.length > 0, header: Boolean(header), off, postings: balancing.length };
}

/**
 * Which rows a window shows, when the ones already cleared are hidden.
 *
 * The accounting does not change: rows arrive here with their balances already worked out over
 * every posting, so a hidden row still contributes to the balance of the next visible one. This
 * only decides what to draw. A row is hidden when it was already cleared when the window opened
 * and the person has not touched it since, so ticking or editing a row never makes it vanish
 * under the hand that just changed it, and anything carrying typed input stays in view so the
 * figure cannot be entered and then lost.
 *
 * `cleared` is the set of row ids that were already cleared at open, `touched` the ids the person
 * has since ticked, unticked, edited, moved or typed a statement balance for.
 */
export function visibleRows(rows, { hide = true, cleared = new Set(), touched = new Set(), searching = false } = {}) {
  // A search is an explicit request to see what matches, so it is not filtered behind the
  // person's back: searching for something and being told it is hidden would be a lie.
  if (!hide || searching) return { shown: rows, hidden: [], hiddenFrom: null, hiddenTo: null };
  const shown = [];
  const hidden = [];
  for (const row of rows) {
    if (cleared.has(row.id) && !touched.has(row.id)) hidden.push(row);
    else shown.push(row);
  }
  return {
    shown,
    hidden,
    hiddenFrom: hidden.length ? hidden[0].date : null,
    hiddenTo: hidden.length ? hidden[hidden.length - 1].date : null,
  };
}

/**
 * Each row whose expected running total was typed, and the difference there: the statement's
 * balance after that line less the journal's. The first row where it is not zero is where the
 * journal and the statement part, which is where to look.
 */
export function checkpoints(rows, expected = {}) {
  const out = [];
  for (const row of rows) {
    if (expected[row.id] == null) continue;
    if (row.balance == null) continue;
    out.push({ id: row.id, expected: expected[row.id], balance: row.balance, difference: expected[row.id] - row.balance });
  }
  return { points: out, first: out.find((point) => point.difference !== 0) || null };
}

/**
 * Where a reconciliation stands. `ticked` is a set of row ids; rows after the statement date
 * are not on the statement and do not count. `outstanding` are the rows on or before the date
 * that are not ticked: a balance assertion counts every posting, so they must be ticked (or
 * re-dated) before the reconciliation can finish.
 */
export function summarize({ data, ticked, statementDate, statementBalance, edits = {}, inserts = [], moved = {} }) {
  const opening = data.start ? data.start.balance : 0;
  const all = ordered(data, { edits, inserts, moved });
  const inRange = all.filter((row) => !statementDate || row.date <= statementDate);
  const on = inRange.filter((row) => ticked.has(row.id));
  // An edit whose amount cannot be read yet leaves the totals unknown until it is saved.
  const unknown = inRange.filter((row) => row.amount == null).length;
  const tickedTotal = unknown ? null : on.reduce((sum, row) => sum + row.amount, 0);
  const expected = unknown ? null : settled(opening + tickedTotal);
  const outstanding = inRange.filter((row) => !ticked.has(row.id));
  const difference = statementBalance == null || expected == null ? null : settled(statementBalance - expected);
  const tooEarly = Boolean(data.start && statementDate && statementDate < data.start.date);
  return {
    opening,
    tickedTotal,
    tickedCount: on.length,
    expected,
    difference,
    shown: inRange.length,
    later: all.length - inRange.length,
    outstanding,
    tooEarly,
    unknown,
    canFinish: difference === 0 && outstanding.length === 0 && !tooEarly && Boolean(statementDate),
  };
}

/**
 * Where a difference probably comes from, best first: a posting whose amount is the whole
 * difference (ticked by mistake, or missing from the ticks), half of it (entered with the wrong
 * sign), and digits swapped in typing, which leave a difference divisible by nine.
 */
export function hints(rows, ticked, difference, style) {
  if (!difference) return [];
  const found = [];
  const say = (minor) => readable(minor, style);
  for (const row of rows) {
    if (row.amount == null) continue;
    const on = ticked.has(row.id);
    if (!on && row.amount === difference) found.push({ id: row.id, reason: `not ticked, and exactly the difference (${say(difference)})` });
    else if (on && row.amount === -difference) found.push({ id: row.id, reason: `ticked, and exactly the difference (${say(-difference)}): is it on the statement?` });
    else if (difference % 2 === 0 && on && row.amount === -difference / 2) found.push({ id: row.id, reason: `half the difference: entered with the wrong sign?` });
  }
  const units = Math.abs(difference) / 10 ** style.precision;
  if (Number.isInteger(units) ? units % 9 === 0 : Math.round(Math.abs(difference)) % 9 === 0) {
    found.push({ id: null, reason: `${say(difference)} divides by 9, which two swapped digits leave (18 typed as 81)` });
  }
  return found;
}

// ---------------------------------------------------------------- writing

/** A posting line with its status mark set to `mark` ('*' or ''), keeping its columns. */
export function remark(line, mark) {
  const match = /^([ \t]+)(?:([*!])([ \t]*))?(.*)$/.exec(line);
  if (!match) return line;
  const [, indent, , gap = '', rest] = match;
  const had = match[2] !== undefined;
  // The width before the account is kept, so amounts stay in their column.
  const width = indent.replace(/\t/g, '    ').length + (had ? 1 + gap.length : 0);
  if (!mark) return `${' '.repeat(Math.max(4, width))}${rest}`;
  const lead = Math.max(2, width - 2);
  return `${' '.repeat(lead)}${mark} ${rest}`;
}

/**
 * A transaction's first line, in its parts: date, secondary date, status, code, description and
 * comment. Unchanged parts are written back exactly as they were.
 */
export function parseHeader(line) {
  const match = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})(=\S+)?([ \t]+[*!])?([ \t]+\([^)]*\))?(.*)$/.exec(line);
  if (!match) return null;
  const rest = match[5];
  const comment = /\s+;/.exec(rest);
  const description = (comment ? rest.slice(0, comment.index) : rest).trim();
  return { date: match[1], date2: match[2] || '', status: match[3] || '', code: match[4] || '', description, comment: comment ? rest.slice(comment.index) : '' };
}

export function formatHeader(header) {
  return `${header.date}${header.date2}${header.status}${header.code}${header.description ? ` ${header.description}` : ''}${header.comment}`;
}

/**
 * A posting line, in its parts: indent, status mark, the account (and the brackets of a virtual
 * posting), the gap after it, the amount text (with any assertion), and a comment.
 */
export function parsePosting(line) {
  const head = /^([ \t]+)(?:([*!])([ \t]*))?(.*)$/.exec(line);
  if (!head || !head[4] || head[4].startsWith(';')) return null;
  // An account name ends at a tab or two spaces, which is what separates it from the amount; a
  // single space is part of the name ("equity:opening balances").
  const separator = /\t| {2,}/.exec(head[4]);
  const name = (separator ? head[4].slice(0, separator.index) : head[4]).trimEnd();
  const rest = separator ? head[4].slice(separator.index + separator[0].length) : '';
  const bracket = /^([([])(.*)([)\]])$/.exec(name);
  const at = rest.indexOf(';');
  return {
    indent: head[1], mark: head[2] || '', markGap: head[3] || '',
    open: bracket ? bracket[1] : '', account: bracket ? bracket[2] : name, close: bracket ? bracket[3] : '',
    gap: separator ? separator[0] : '', amount: (at >= 0 ? rest.slice(0, at) : rest).trim(), comment: at >= 0 ? rest.slice(at).trimEnd() : '',
  };
}

/**
 * A posting line written from its parts. `end` is the column its amount should end at, so a
 * rewritten amount stays right-aligned with the transaction's others; the gap is at least two
 * spaces, which is what separates an account from an amount.
 */
export function formatPosting(parts, end = 0, was = parts) {
  // The lead is the original's, re-marked, so the account stays in its column.
  const lead = remark(`${was.indent}${was.mark ? `${was.mark}${was.markGap}` : ''}x`, parts.mark).slice(0, -1);
  const name = `${lead}${parts.open}${parts.account}${parts.close}`;
  if (!parts.amount) return `${name}${parts.comment ? `  ${parts.comment}` : ''}`;
  const gap = Math.max(2, end ? end - name.length - parts.amount.length : (parts.gap || '    ').replace(/\t/g, '    ').length);
  return `${name}${' '.repeat(gap)}${parts.amount}${parts.comment ? `  ${parts.comment}` : ''}`;
}

/** Where the amount on a posting line ends, or 0 if it has none. */
function amountEnd(line) {
  const parts = parsePosting(line);
  if (!parts || !parts.amount) return 0;
  return line.indexOf(parts.amount) + parts.amount.length;
}

/** The text a new posting starts from: a date, a description to write, the account and an amount. */
export function template(date, account, minor, style) {
  return `${date} \n    ${account}    ${minor == null ? '' : journalAmount(minor, style)}\n    `;
}

/** The transaction that proves the statement balance: one posting of nothing, asserting. */
export function assertionText(date, account, minor, style, inclusive = false) {
  const zero = journalAmount(0, style);
  return `${date} * Reconciled with statement\n    ${account}    ${zero} ${inclusive ? '=*' : '='} ${journalAmount(minor, style)}\n`;
}

/**
 * Set the cleared state of some of a transaction's postings, by the one rule hledger reads
 * marks with: a posting is what its own mark says, and with no mark of its own, what its
 * transaction's line says.
 *
 * `lines` is the transaction's text, changed in place; `entries` are the lines of the postings
 * this window is about, each with whether it should be cleared. A change reaches exactly those
 * postings and leaves every other posting reading as it did:
 *
 *   posting style      ticking marks the posting `*`, or takes off a stray own mark when the
 *                      transaction's line already clears it. Unticking takes the posting's own
 *                      mark off; when the transaction's line is what clears it, that mark moves
 *                      down onto the other postings that were reading it, and off this one. A
 *                      pending `!` is never written as a stand-in for "not cleared".
 *   transaction style  the transaction's line carries the state for the whole transaction, and
 *                      these postings lose their own marks so that they read it. Unticking takes
 *                      the mark off the line, rather than writing pending.
 *
 * Returns false when the first line is not a transaction's, and changes nothing then.
 */
export function setMarks(lines, entries, style = 'posting') {
  const top = lines.findIndex((line) => parseHeader(line));
  if (top < 0) return false;
  let header = parseHeader(lines[top]).status.trim();
  const own = (at) => (parsePosting(lines[at]) || {}).mark || '';
  const cleared = (at) => (own(at) || header) === '*';
  const setHeader = (mark) => { lines[top] = markTransaction(lines[top], mark); header = mark; };
  const postings = lines.map((line, at) => (at > top && /^[ \t]/.test(line) && !line.trim().startsWith(';') && parsePosting(line) ? at : -1)).filter((at) => at > top);
  if (style === 'transaction') {
    const want = entries.some((entry) => entry.want);
    if (entries.every((entry) => cleared(entry.at) === want && !own(entry.at))) return true;
    if (want && header !== '*') setHeader('*');
    if (!want && header === '*') setHeader('');
    for (const entry of entries) if (own(entry.at)) lines[entry.at] = remark(lines[entry.at], '');
    return true;
  }
  const off = entries.filter((entry) => !entry.want && cleared(entry.at));
  if (off.length && header === '*') {
    // The transaction's line is what clears these: it comes off, and every posting that was
    // reading it gets the mark itself, so only the ones being unticked change.
    const leaving = new Set(off.map((entry) => entry.at));
    for (const at of postings) if (!leaving.has(at) && !own(at)) lines[at] = remark(lines[at], '*');
    setHeader('');
  }
  for (const entry of off) if (own(entry.at)) lines[entry.at] = remark(lines[entry.at], '');
  for (const entry of entries) {
    if (!entry.want || cleared(entry.at)) continue;
    lines[entry.at] = remark(lines[entry.at], header === '*' ? '' : '*');
  }
  return true;
}

/**
 * Where the marks of the transactions in view disagree with each other, best said before a
 * write: a posting whose own mark says one thing and its transaction's line another, and, when
 * marking whole transactions, a posting mark that marking will take off or two postings to this
 * account in one transaction that are not in the same state.
 */
export function markConflicts(rows, style = 'posting') {
  const out = [];
  const groups = new Map();
  for (const row of rows) {
    if (!row.where) continue;
    const key = transactionOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const word = (status) => (status === 'Cleared' ? 'cleared' : status === 'Pending' ? 'pending' : 'not marked');
  for (const group of groups.values()) {
    const first = group[0];
    const said = new Set();
    for (const row of group) {
      if (row.ownMark && row.transactionMark !== 'Unmarked' && row.status !== row.transactionMark) {
        said.add(`its line says ${word(row.transactionMark)} but this account's posting says ${word(row.status)}`);
      } else if (row.ownMark && style === 'transaction') {
        said.add(`this account's posting carries its own mark (${word(row.status)}); marking the whole transaction would take it off`);
      }
    }
    if (style === 'transaction' && new Set(group.map((row) => row.status)).size > 1) {
      said.add(`its ${group.length} postings to this account are not in the same state; marking the transaction makes them one`);
    }
    for (const why of said) out.push({ id: first.id, date: first.date, description: first.description, why });
  }
  return out;
}

/**
 * The text changes that record a reconciliation, for each file touched.
 *
 * `texts` maps a file path to its contents as the app has it. A transaction is changed as a
 * block of lines, found where hledger said it is: replaced by an edit's text, re-marked where a
 * tick changed (the reconciled account's postings only), and given an assertion on its last
 * posting to the account when a typed running balance matches. A new transaction is written
 * after the one it was added beside, or at the end; with `finish`, the statement's assertion
 * goes last. Anything that cannot be done exactly is reported in `missing`, never guessed at.
 */
export function plan({ data, texts, ticked, finish = null, edits = {}, inserts = [], expected = {}, moved = {}, style = 'posting', relocate = [], replace = [] }) {
  const files = new Map();
  const missing = [];
  const fileOf = (path) => {
    if (!files.has(path)) {
      if (texts[path] == null) return null;
      files.set(path, { path, before: texts[path], ...cutLines(texts[path]), changes: [], blocks: [], appended: '', inserted: [] });
    }
    return files.get(path);
  };
  const rows = ordered(data, { edits, inserts, moved });
  const baseRows = ordered(data, { edits, moved });
  const asserting = new Map(checkpoints(rows, expected).points.filter((point) => point.difference === 0).map((point) => [point.id, point.balance]));
  const sign = data.inclusive ? '=*' : '=';

  /** The lines in a block that post to the account, in order. */
  const ourLines = (block, exact = null) => block
    .map((line, at) => ({ line, at, parts: /^[ \t]/.test(line) && !line.trim().startsWith(';') ? parsePosting(line) : null }))
    .filter((entry) => entry.parts && (exact ? entry.parts.account === exact : belongs(entry.parts.account, data.account, data.inclusive)));

  /** Put an assertion on a posting line, writing out an amount hledger would infer. */
  const assertOn = (block, at, value, balance) => {
    const parts = parsePosting(block[at]);
    const written = parts.amount && !/^=/.test(parts.amount) ? parts.amount.replace(/\s*=.*$/, '') : null;
    if (!written && value == null) return false;
    const column = Math.max(0, ...block.map((line) => amountEnd(line)));
    block[at] = formatPosting({ ...parts, amount: `${written || journalAmount(value, data.style)} ${sign} ${journalAmount(balance, data.style)}` }, column, parts);
    return true;
  };

  const groups = new Map();
  for (const row of data.rows) {
    if (!groups.has(transactionOf(row))) groups.set(transactionOf(row), []);
    groups.get(transactionOf(row)).push(row);
  }
  for (const group of groups.values()) {
    const editedRow = group.find((row) => edits[row.id] && edits[row.id].text != null);
    // What the ticks ask of this transaction. In transaction style the transaction is one thing,
    // cleared if any of its rows here is ticked; in posting style each row is its own.
    const groupWant = group.some((row) => ticked.has(row.id));
    const wantOf = (row) => (style === 'transaction' ? groupWant : ticked.has(row.id));
    // A transaction whose ticks agree with what hledger reads for it is never rewritten. An
    // edited one is written as the person wrote it, marks and all.
    const markWork = !editedRow && group.some((row) => wantOf(row) !== (row.status === 'Cleared'));
    const assertRow = group.find((row) => asserting.has(row.id));
    // A move on its own is a change to write, so it counts as work like a mark does.
    const movedDate = group.map((row) => moved[row.id]).find(Boolean) || null;
    if (!editedRow && !markWork && !assertRow && !movedDate) continue;
    const first = group[0];
    if (group.some((row) => row.generated)) { missing.push({ id: first.id, why: 'generated by a rule, not written in the file' }); continue; }
    const file = fileOf(first.where.file);
    if (!file) { missing.push({ id: first.id, why: `${first.where.file} is not loaded` }); continue; }
    const start = first.where.first - 1;
    const end = Math.max(first.where.last - 1, first.where.first);
    const block = file.lines.slice(start, end);
    if (!parseHeader(block[0] || '')) { missing.push({ id: first.id, why: 'its first line is not where hledger said it was' }); continue; }
    let next;
    if (editedRow) {
      const text = fillCommodity(edits[editedRow.id].text, data.style, editedRow.text);
      next = text.trim() ? text.replace(/\s+$/, '').split('\n') : [];
      if (next.length && assertRow) {
        const ours = ourLines(next);
        const read = readTransaction(next.join('\n'), data.account, data.style, data.inclusive);
        const last = ours[ours.length - 1];
        if (!last || !assertOn(next, last.at, read.values[read.values.length - 1], asserting.get(assertRow.id))) {
          missing.push({ id: editedRow.id, why: 'the edited transaction\'s amount cannot be worked out here, so its running balance cannot be asserted; write it first' });
          continue;
        }
      }
    } else {
      next = [...block];
      const entries = [];
      for (const row of group) {
        const own = ourLines(next, row.account)[row.where.occurrence];
        if (!own) { missing.push({ id: row.id, why: 'its line was not found where hledger said it was' }); next = null; break; }
        entries.push({ at: own.at, want: wantOf(row) });
        if (asserting.has(row.id)) assertOn(next, own.at, row.amount, asserting.get(row.id));
      }
      if (!next) continue;
      if (markWork) setMarks(next, entries, style);
    }

    // A move rewrites the date on the transaction's own first line. It is done inside this block,
    // on the same lines the marks and assertions are written into, so a move combined with any of
    // them composes rather than conflicting.
    if (movedDate && next.length) {
      const header = parseHeader(next[0]);
      if (header) next[0] = formatHeader({ ...header, date: movedDate });
      else missing.push({ id: first.id, why: 'its first line is not a date and description, so its date cannot be changed here' });
    }
    if (next.length === block.length) {
      next.forEach((line, at) => {
        if (line !== block[at]) file.changes.push({ line: start + at + 1, before: block[at], after: line, id: first.id });
      });
      for (let at = 0; at < next.length; at += 1) file.lines[start + at] = next[at];
    } else {
      file.blocks.push({ index: start, count: block.length, lines: next, line: start + 1, before: block.join('\n'), after: next.join('\n') });
    }
  }
  // A transaction moved within its day: its lines leave where they are and go in front of, or
  // after, its neighbour's. Only the order changes, never a character of either transaction.
  for (const move of relocate) {
    const row = data.rows.find((entry) => entry.id === move.id);
    const target = move.to ? data.rows.find((entry) => entry.id === move.to.id) : null;
    if (!row || !target || row.generated || target.generated) { missing.push({ id: move.id, why: 'there is no written transaction to move it beside' }); continue; }
    if (row.where.file !== target.where.file) { missing.push({ id: move.id, why: `its neighbour is in ${target.where.file}, and a day's order across files is the order they are included in` }); continue; }
    const file = fileOf(row.where.file);
    if (!file) { missing.push({ id: move.id, why: `${row.where.file} is not loaded` }); continue; }
    const start = row.where.first - 1;
    const block = file.lines.slice(start, Math.max(row.where.last - 1, row.where.first));
    if (!parseHeader(block[0] || '') || !parseHeader(file.lines[target.where.first - 1] || '')) { missing.push({ id: move.id, why: 'its first line is not where hledger said it was' }); continue; }
    file.blocks.push({ index: start, count: block.length, lines: [], line: start + 1, before: block.join('\n'), after: '' });
    const side = move.to.side === 'after' ? 'after' : 'before';
    const index = side === 'after' ? target.where.last - 1 : target.where.first - 1;
    file.inserted.push({ index, line: index + 1, side, text: `${block.join('\n')}\n` });
  }
  // A transaction of another account, rewritten in place: what moving a posting to this account
  // does. It is written only over the very text the window showed, so an edit made outside the
  // window since is never overwritten.
  for (const entry of replace) {
    const file = fileOf(entry.file);
    if (!file) { missing.push({ id: null, why: `${entry.file} is not loaded` }); continue; }
    const start = entry.first - 1;
    const block = file.lines.slice(start, Math.max(entry.last - 1, entry.first));
    if (block.join('\n').replace(/\s+$/, '') !== String(entry.before || '').replace(/\s+$/, '')) {
      missing.push({ id: null, why: 'that transaction changed outside this window since it was found, so it was not touched' });
      continue;
    }
    const next = String(entry.after || '').replace(/\s+$/, '').split('\n');
    if (next.length === block.length) {
      next.forEach((line, at) => { if (line !== block[at]) file.changes.push({ line: start + at + 1, before: block[at], after: line, id: null }); });
      for (let at = 0; at < next.length; at += 1) file.lines[start + at] = next[at];
    } else {
      file.blocks.push({ index: start, count: block.length, lines: next, line: start + 1, before: block.join('\n'), after: next.join('\n') });
    }
  }
  for (const file of files.values()) file.changes.sort((left, right) => left.line - right.line);

  const lastFile = () => {
    const last = [...data.rows].reverse().find((row) => !row.generated && texts[row.where.file] != null);
    return last ? last.where.file : Object.keys(texts)[0];
  };
  for (const insert of inserts) {
    const lines = fillCommodity(String(insert.text || ''), data.style).replace(/\s+$/, '').split('\n');
    const read = readTransaction(lines.join('\n'), data.account, data.style, data.inclusive);
    if (!read.header) { missing.push({ id: insert.id, why: 'a new transaction needs a first line with its date' }); continue; }
    // A new transaction is added because the statement shows it, so it is cleared the way this
    // journal marks things, unless its text already says how it stands.
    if (ticked.has(insert.id)) setMarks(lines, ourLines(lines).map((entry) => ({ at: entry.at, want: true })), style);
    if (asserting.has(insert.id)) {
      const ours = ourLines(lines);
      const last = ours[ours.length - 1];
      if (!last || !assertOn(lines, last.at, read.values[read.values.length - 1], asserting.get(insert.id))) {
        missing.push({ id: insert.id, why: 'the new transaction\'s amount cannot be worked out here, so its running balance cannot be asserted' });
        continue;
      }
    }
    const text = `${lines.join('\n')}\n`;
    // Where the list will show it, which is where the file has to have it (see placement).
    const place = placement(baseRows, { anchor: insert.after, date: read.date });
    const beside = place ? data.rows.find((row) => row.id === place.id) : null;
    const path = beside ? beside.where.file : insert.file || lastFile();
    const file = path ? fileOf(path) : null;
    if (!file) { missing.push({ id: insert.id, why: 'there is no file to add it to' }); continue; }
    // `index` is where the splice goes, zero-based like every other index here; `line` is the
    // same place numbered from one like the editor: the line the new text is put in front of.
    if (beside && place.side === 'after') file.inserted.push({ index: beside.where.last - 1, line: beside.where.last, side: 'after', text });
    else if (beside) file.inserted.push({ index: beside.where.first - 1, line: beside.where.first, side: 'before', text });
    else file.appended += `${file.appended ? '\n' : ''}${text}`;
  }
  // The assertion, whether or not there is a file to append it to: a read-only journal still
  // gets it, to copy in by hand.
  const assertion = finish ? assertionText(finish.date, data.account, finish.balance, data.style, data.inclusive) : '';
  if (finish) {
    const path = finish.file || lastFile();
    const file = path ? fileOf(path) : null;
    if (file) file.appended += `${file.appended ? '\n' : ''}${assertion}`;
    else missing.push({ id: null, why: `${path || 'the journal'} cannot be read here, so the assertion has nowhere to go` });
  }
  const out = [];
  for (const file of files.values()) {
    if (!file.changes.length && !file.appended && !file.inserted.length && !file.blocks.length) continue;
    // Replaced and inserted blocks last, from the bottom up, so every line number still holds.
    const lines = [...file.lines];
    const breaks = [...file.breaks];
    const usual = usualBreak(breaks);
    const edits = [
      ...file.blocks.map((entry, at) => ({ index: entry.index, count: entry.count, lines: entry.lines, at })),
      ...file.inserted.map((entry, at) => ({ index: entry.index, count: 0, lines: entry.side === 'before' ? [...entry.text.trimEnd().split('\n'), ''] : ['', ...entry.text.trimEnd().split('\n')], at: 1000 + at })),
    ].sort((left, right) => right.index - left.index || right.at - left.at);
    for (const entry of edits) {
      let count = entry.count;
      // A deleted transaction takes one of the blank lines around it, so no double gap is left.
      if (!entry.lines.length && lines[entry.index + count] === '' && (entry.index === 0 || lines[entry.index - 1] === '')) count += 1;
      lines.splice(entry.index, count, ...entry.lines);
      breaks.splice(entry.index, count, ...entry.lines.map(() => usual));
    }
    let after = joinLines(lines, breaks);
    if (file.appended) after = `${after}${after.endsWith('\n') ? '' : usual}${usual}${file.appended.replace(/\n/g, usual)}`;
    out.push({
      path: file.path, before: file.before, after, changes: file.changes, appended: file.appended,
      inserted: file.inserted.map(({ line, side, text }) => ({ line, side, text })),
      replaced: file.blocks.map(({ line, before, after: written }) => ({ line, before, after: written })),
    });
  }
  return { files: out, missing, assertion, asserted: asserting.size };
}
