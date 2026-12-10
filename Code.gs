/**
 * email2notion — Gmail label "Transaction" → Notion "Spending" database.
 * Parsed in-house (no AI). Each parser recognises its emails by their content, not the sender.
 * All outgoing money is imported; incoming money is skipped, except refunds (negative rows).
 * Category is left empty — it's set on the Notion side.
 *
 * Setup:
 *   1. script.google.com → New project → paste this file.
 *   2. Project Settings → Script Properties:
 *        NOTION_TOKEN  = secret_xxx   (notion.so/my-integrations; then on the Spending
 *                                      page: ••• → Connections → add the integration)
 *        NOTION_DB_ID  = <32-char id from the Spending database URL>
 *   3. Run sync() once           → backfills everything under the label.
 *   4. Run installTrigger() once → runs sync() every 5 minutes.
 */

const LABEL = 'Transaction';

// ---------- main ----------

function sync() {
  // Only one sync at a time: a manual run overlapping the 5-minute trigger (or two triggers)
  // would otherwise both see the same emails as new and create duplicate rows.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return console.log('Another sync is running; skipping this one');
  try {
    syncLocked();
  } finally {
    lock.releaseLock();
  }
}

function syncLocked() {
  const triggers = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'sync');
  if (triggers.length > 1) console.warn(`${triggers.length} sync triggers exist — run installTrigger() to keep one`);
  const props = PropertiesService.getScriptProperties();
  const missing = ['NOTION_TOKEN', 'NOTION_DB_ID'].filter(k => !props.getProperty(k));
  if (missing.length) {
    throw new Error('Missing Script Properties: ' + missing.join(', ') +
      ' (Project Settings → Script Properties → Save script properties). Found: ' +
      (props.getKeys().join(', ') || 'none'));
  }
  const since = Number(props.getProperty('WATERMARK') || 0);
  const query = `label:${LABEL}` + (since ? ` after:${Math.floor(since / 1000) - 60}` : '');
  console.log(`Query: ${query} (watermark ${since ? new Date(since).toISOString() : 'none'})`);

  const messages = GmailApp.search(query, 0, 100)
    .flatMap(t => t.getMessages())
    .filter(m => m.getDate().getTime() > since);
  byDate(messages);
  if (!messages.length) return console.log('Nothing new');

  const { created } = importMessages(messages, props, {
    afterEach: msg => props.setProperty('WATERMARK', String(msg.getDate().getTime())),
  });
  console.log(`Done: ${created} created`);
}

/**
 * Parse + create rows for messages (oldest first).
 * opts: afterEach(msg), deadline (ms; stops early), only (a PARSERS source; other banks are skipped).
 */
function importMessages(messages, props, { afterEach, deadline, only } = {}) {
  // One Notion read to dedupe against, instead of a query per email/row.
  const existing = notionExisting(new Date(messages[0].getDate() - 15 * 864e5));
  let created = 0, done = 0;
  for (const msg of messages) {
    if (++done % 25 === 0) console.log(`  …${done}/${messages.length} emails, ${created} created`);
    if (deadline && Date.now() > deadline) {
      return { created, timedOut: true };
    }
    if (existing.gmailIds.has(msg.getId())) {
      console.log('Already imported: ' + msg.getSubject());
    } else {
      fxSeen = 0;
      const parsed = parseMessage(msg);
      if (fxSeen) props.setProperty('LAST_FX_RATE', String(fxSeen));
      if (!parsed) {
        if (!only) console.warn('Unrecognised format: ' + msg.getSubject());
      } else if (only && parsed.source !== only) {
        // backfilling another bank
      } else {
        if (!parsed.txs.length) console.log(`No spending (${parsed.source}): ${msg.getSubject()}`);
        for (const tx of parsed.txs) {
          if (existing.keys.has(tx.key)) { console.log('Exists: ' + tx.merchant); continue; }
          if (tx.cancels) { // name the reversal after the row it cancels, if we have it
            const orig = existing.keys.get(tx.cancels);
            tx.merchant = orig ? orig + ' (cancelled)' : 'Cancelled (' + parsed.source + ')';
          }
          if (tx.currency === 'USD' && !tx.fxRate) tx.fxRate = Number(props.getProperty('LAST_FX_RATE')) || null;
          notionCreate({ ...tx, paidWith: parsed.source, gmailId: msg.getId() });
          existing.keys.set(tx.key, tx.merchant);
          created++;
          console.log(`Created (${parsed.source}): ${tx.merchant} ${tx.amount} ${tx.currency}`);
        }
      }
    }
    if (afterEach) afterEach(msg);
  }
  return { created, timedOut: false };
}

/** Sort oldest first, reading each date once (every getDate() is a Gmail call). */
function byDate(messages) {
  const t = new Map(messages.map(m => [m, m.getDate().getTime()]));
  return messages.sort((a, b) => t.get(a) - t.get(b));
}

// ---------- backfill ----------

// One-off import of older emails. Set these, then run backfill() until it logs "Backfill finished".
//   bank:  a PARSERS source ('OCTO', 'Jenius CC', 'OCBC', 'Jago'), or '' for every bank
//   start: first day to import (WIB)
// Doesn't touch the sync watermark; rows already in Notion are skipped.
const BACKFILL = { bank: 'Jenius Debit', start: '2026-01-01' };

/** Each run imports for ~5 minutes; run it again and it continues where it left off. */
function backfill() {
  const { bank, start } = BACKFILL;
  const parser = bank && PARSERS.find(p => p.source === bank);
  if (bank && !parser) throw new Error(`Unknown bank "${bank}" — use one of: ${PARSERS.map(p => p.source).join(', ')}`);

  // Resume point, only valid for the same bank + start (changing BACKFILL starts over).
  const props = PropertiesService.getScriptProperties();
  const saved = JSON.parse(props.getProperty('BACKFILL_CURSOR') || '{}');
  const from = saved.bank === bank && saved.start === start ? saved.from
    : new Date(start + 'T00:00:00+07:00').getTime() / 1000;
  const query = `label:${LABEL} after:${from - 60}` + (parser && parser.search ? ' ' + parser.search : '');

  const threads = [];
  for (let i = 0, page; (page = GmailApp.search(query, i, 500)).length; i += page.length) threads.push(...page);
  const messages = [];
  for (let i = 0; i < threads.length; i += 500) { // API limit: 500 threads per call
    messages.push(...GmailApp.getMessagesForThreads(threads.slice(i, i + 500)).flat());
  }
  byDate(messages);
  console.log(`Backfill ${bank || 'all banks'} from ${new Date(from * 1000).toISOString()}: ${messages.length} emails`);
  if (!messages.length) return console.log('Backfill finished');

  const { created, timedOut } = importMessages(messages, props, {
    only: bank || undefined,
    deadline: Date.now() + 5 * 60 * 1000,
    afterEach: msg => props.setProperty('BACKFILL_CURSOR',
      JSON.stringify({ bank, start, from: Math.floor(msg.getDate() / 1000) })),
  });
  console.log(timedOut ? `${created} created — run backfill again to continue`
                       : `Backfill finished: ${created} created`);
}

// ---------- format detection ----------
// Each parser says whether an email is "its" format by looking at the content, then parses it.
// To support a new bank, add an entry here. `source` becomes the "Paid with" value.
// Optional `search`: Gmail search terms that find this bank's emails (makes backfill() faster).

const PARSERS = [
  { source: 'OCTO',      detect: t => /Time \(WIB\) \| Amount \|/.test(t), parse: parseOcto },
  { source: 'Jenius CC', detect: t => /Card number:/.test(t) && /Merchant:/.test(t) && /Total:/.test(t),
    parse: parseJenius },
  { source: 'Jenius CC', detect: t => /Your transaction on Jenius [\d*]+ has been cancelled/.test(t) && /Total:/.test(t),
    parse: parseJeniusCancel, search: '"transaction has been cancelled"' },
  { source: 'OCBC',      detect: t => /QR Payment request has been successful/.test(t) && /Amount Pay/.test(t),
    parse: parseOcbcQr, search: '"QR Payment request has been successful"' },
  { source: 'Jago',      detect: t => /You have (made a payment,|sent your money) and here are the details/.test(t) && /Transaction Date/.test(t),
    parse: parseJago, search: '"You have made a payment"' },
  { source: 'Jenius Debit', detect: t => /A transaction of [A-Z]{3}[\d.,]+ was made from your m-Card/.test(t),
    parse: parseJeniusDebit, search: '"was made from your m-Card"' },
  { source: 'Wise',      detect: t => /You spent [\d.,]+ [A-Z]{3} at /.test(t) && /The Wise team/.test(t),
    parse: parseWise, search: '"You spent"' },
];

/** { source, txs } for the first parser that recognises the email, or null. */
function parseMessage(msg) {
  const html = msg.getBody();
  const tryText = t => {
    const p = t && PARSERS.find(p => p.detect(t));
    return p ? { source: p.source, txs: p.parse(t, msg) } : null;
  };
  // Plain body only if the HTML wasn't recognised (each body fetch is a Gmail call).
  return tryText(html ? htmlToText(html) : '') || tryText(msg.getPlainBody() || '');
}

// ---------- OCTO (CIMB OCTO tracker) ----------
// HTML table "Time (WIB) | Amount | [Balance |] Description"; after htmlToText each transaction is:
//   2026-01-31 11:20 | -US$10,00 | OVERBOOKING
//   ATM Master 3DSEXAMPLE MERCHANT
//   5576000000000000 000000000001000 USD
// ...followed by "Account 0000000000 (OCTO Savers USD)". Times are WIB (+07:00).

// Some emails have an extra Balance column between Amount and Description.
const OCTO_ROW =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) \| ([+-])(Rp|US\$)\s?([\d.]+,\d{2})(?: \| -?(?:Rp|US\$)\s?[\d.]+,\d{2})? \| (.*)$/;

function parseOcto(t) {
  const lines = t.split('\n');
  const accountLine = lines.find(l => /^Account /.test(l)) || '';
  const last4 = ((accountLine.match(/Account\s+(\d+)/) || [])[1] || '').slice(-4);
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(OCTO_ROW);
    if (!head) continue;
    const desc = [head[6]];
    while (i + 1 < lines.length && !OCTO_ROW.test(lines[i + 1]) && !/^Account /.test(lines[i + 1])) {
      desc.push(lines[++i]);
    }
    const [, date, time, sign, cur, amt] = head;
    const clean = desc.filter(l => l && !/^Balance/i.test(l));
    const code = clean[0] || '';
    const text = clean.join(' ');

    const type = octoType(sign, code, text);
    if (octoFx(clean)) fxSeen = octoFx(clean); // remembered even for rows we skip
    if (type === 'money-in') continue; // not spending

    const currency = cur === 'Rp' ? 'IDR' : 'USD';
    const fx = octoFx(clean);
    const merchant = type === 'fee' ? code
      : type === 'topup' ? walletName(text) + ' top-up'
      : type === 'transfer' && fx ? `FX ${currency}→${currency === 'IDR' ? 'USD' : 'IDR'}`
      : type === 'transfer' ? transferRecipient(clean) || code
      : octoMerchant(clean.filter(l => !FX_LINE.test(l)));
    const amount = parseAmount(amt) * (type === 'refund' ? -1 : 1);
    const iso = `${date}T${time}:00+07:00`;
    out.push({
      date: iso,
      amount,
      currency,
      merchant: type === 'refund' ? merchant + ' (refund)' : merchant,
      fxRate: fx || null,
      raw: [`${date} ${time} ${sign}${cur} ${amt}`, ...clean, accountLine].join('\n'),
      key: makeKey(iso, amount, currency, last4),
    });
  }
  return out;
}

const WALLETS = /GOPAY|OVO|DANA|SHOPEEPAY|KWIK/i;

// The tracker adds exchange-rate lines (IDR per USD):
//   ≈ US$1,00 @ 18.420                                  (on IDR rows)
//   ≈ Rp 18.420,00 @ 18.420                             (on USD rows)
//   FX US$1,00 → Rp 18.355,00 @ 18.355 (from 0000000000)  (IDR side of a USD→IDR conversion)
const FX_LINE = /^(≈|FX )\s*.*@\s*([\d.,]+)/;

let fxSeen = 0; // latest rate seen while parsing; sync() saves it as LAST_FX_RATE

/** IDR-per-USD rate from the row's description, or 0. */
function octoFx(desc) {
  const m = desc.map(l => l.match(FX_LINE)).find(Boolean);
  return m ? parseAmount(m[2]) : 0;
}

/** 'purchase' | 'fee' | 'topup' | 'transfer' | 'refund' | 'money-in' (naming only, not category). */
function octoType(sign, code, text) {
  if (sign === '+') return /REFUND/i.test(text) ? 'refund' : 'money-in';
  if (/CHARGE|FEE/i.test(code) && !/PURCH/i.test(text)) return 'fee';
  if (WALLETS.test(text) && /OVERBOOKING TO|TRF TO/i.test(code + ' ' + text)) return 'topup';
  if (/^TR TO REMITT|^OVERBOOKING TO\b/i.test(code) || /\bTRF TO\b/i.test(text)) return 'transfer';
  return 'purchase';
}

/** "OCTOmobile TO STARBUCKS - XX" / "OCTOmobile TRF TO JANE" → "STARBUCKS" / "JANE". */
function transferRecipient(desc) {
  const line = desc.find(l => /^OCTOmobile (TRF )?TO\s/i.test(l));
  return line ? line.replace(/^OCTOmobile (TRF )?TO\s+/i, '').replace(/\s+-\s+.*$/, '').trim() : '';
}

function walletName(text) {
  const m = text.match(/GOPAY|OVO|DANA|SHOPEEPAY/i);
  return m ? m[0].charAt(0) + m[0].slice(1).toLowerCase() : 'E-wallet';
}

function octoMerchant(desc) {
  const qr = desc.find(l => /^QR Purchase/i.test(l));
  if (qr) return qr.replace(/^QR Purchase( SA)?( O(ff|n) US)?\s*/i, '').trim();
  const card = desc.find(l => /^RS PURCH\s/i.test(l));
  if (card) return card.replace(/^RS PURCH\s+/i, '').trim();
  const line = desc[1] || desc[0] || '';
  return line
    .replace(/^OCTOmobile\s+/i, '')
    .replace(/^ATM Master (PURCH|3DS)/i, '')
    .trim() || desc[0];
}

// ---------- Jenius credit card ----------
//   Card number: 000000******0000
//   Merchant: % EXAMPLE MERCHANT ID
//   Transaction date & time: 31 JAN 2026 07:40:04 WIB
//   Total: IDR 50,000.00
// (in the HTML version labels and values may be separated by " | ")

function parseJenius(t) {
  const field = name => (t.match(new RegExp(name + ':\\s*(?:\\|\\s*)?(.+)')) || [])[1];
  const card = ((field('Card number') || '').match(/(\d{4})\s*$/) || [])[1] || '';
  const merchant = field('Merchant');
  const dt = (field('Transaction date & time') || '').match(/(\d{1,2}) (\w{3}) (\d{4}) (\d{2}:\d{2})/);
  const total = (field('Total') || '').match(/([A-Z]{3})\s*([\d.,]+)/);
  if (!merchant || !dt || !total) return [];

  const date = `${dt[3]}-${MONTHS[dt[2].toUpperCase()]}-${dt[1].padStart(2, '0')}T${dt[4]}:00+07:00`;
  const amount = parseAmount(total[2]);
  const totalLine = (t.match(/Total:.*$/m) || [''])[0];
  return [{
    date,
    amount,
    currency: total[1],
    merchant: merchant.replace(/^%\s*/, '').replace(/\s*\|.*$/, '').trim(),
    raw: t.slice(t.search(/Card number:/), t.search(/Total:.*$/m)).trim() + '\n' + totalLine,
    key: makeKey(date, amount, total[1], card),
  }];
}

// ---------- Jenius credit card: cancelled transaction ----------
//   Your transaction on Jenius 000000******0000 has been cancelled. ...
//   Merchant: Reversal Contactless Transaction        ← generic ("Refund", …), not the real merchant
//   Transaction date & time: 31 JAN 2026 20:42:21 WIB ← same as the original transaction
//   Total: USD 1.00
// Date + total + card give the original's Key, so this becomes a negative row named after it.

function parseJeniusCancel(t) {
  const card = (t.match(/Your transaction on Jenius [\d*]*?(\d{4}) has been cancelled/) || [])[1] || '';
  const field = name => (t.match(new RegExp(name + ':\\s*(?:\\|\\s*)?(.+)')) || [])[1];
  const dt = (field('Transaction date & time') || '').match(/(\d{1,2}) (\w{3}) (\d{4}) (\d{2}:\d{2})/);
  const total = (field('Total') || '').match(/([A-Z]{3})\s*([\d.,]+)/);
  if (!dt || !total) return [];

  const date = `${dt[3]}-${MONTHS[dt[2].toUpperCase()]}-${dt[1].padStart(2, '0')}T${dt[4]}:00+07:00`;
  const amount = parseAmount(total[2]);
  const start = t.search(/Your transaction on Jenius/), end = t.search(/Total:.*$/m);
  return [{
    date,
    amount: -amount,
    currency: total[1],
    merchant: 'Cancelled',
    raw: t.slice(start, end).trim() + '\n' + (t.match(/Total:.*$/m) || [''])[0],
    cancels: makeKey(date, amount, total[1], card),
    key: makeKey(date, -amount, total[1], card),
  }];
}

// ---------- Jenius debit (m-Card) ----------
//   A transaction of IDR18,854 was made from your m-Card (*** 0000) at EXAMPLE MERCHANT    CITY
//   on 31-01-2026 20:40:07 UTC+07:00.
// Merchant names sometimes end in a reference/phone number, which is dropped.

function parseJeniusDebit(t) {
  const m = t.replace(/\s+/g, ' ').match(
    /A transaction of ([A-Z]{3})\s?([\d.,]+) was made from your m-Card \(\*+ ?(\d{4})\) at (.+?) on (\d{2})-(\d{2})-(\d{4}) (\d{2}:\d{2}):\d{2} UTC([+-]\d{2}:\d{2})/);
  if (!m) return [];
  const [sentence, currency, amt, last4, name, dd, mm, yyyy, hhmm, tz] = m;
  const date = `${yyyy}-${mm}-${dd}T${hhmm}:00${tz}`;
  const amount = parseAmount(amt);
  return [{
    date,
    amount,
    currency,
    merchant: name.replace(/(\s+\d{6,})+$/, '').replace(/^%\s*/, '').trim() || name,
    raw: sentence,
    key: makeKey(date, amount, currency, last4),
  }];
}

// ---------- OCBC QR payment ----------
// After htmlToText:
//   FROM
//   JOHN DOE
//   IDR 000000000000
//   ...
//   Merchant PAN | 0000000000000000000
//   EXAMPLE MERCHANT
//   JAKARTA SELATAN, 12190
//   ...
//   Amount Pay | IDR 18900.00
//   Tip | IDR 0.00
//   ...
//   Reference No.: MB20260131221417xxxx      ← MB + yyyyMMddHHmmss (WIB)

function parseOcbcQr(t) {
  const lines = t.split('\n');
  const field = name => (t.match(new RegExp('^' + name + '\\s*\\|\\s*(.+)$', 'm')) || [])[1] || '';
  const money = s => s.match(/([A-Z]{3})\s*([\d.,]+)/);
  const pay = money(field('Amount Pay'));
  const tip = money(field('Tip'));
  const panIdx = lines.findIndex(l => /^Merchant PAN\b/.test(l));
  const merchant = panIdx >= 0 ? lines[panIdx + 1] : '';
  const ts = (t.match(/Reference No\.:\s*MB(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/) || []);
  if (!pay || !merchant || !ts.length) return [];

  const account = (lines.find(l => /^[A-Z]{3} \d{6,}$/.test(l)) || '').replace(/\D/g, '');
  const date = `${ts[1]}-${ts[2]}-${ts[3]}T${ts[4]}:${ts[5]}:00+07:00`;
  const amount = parseAmount(pay[2]) + (tip ? parseAmount(tip[2]) : 0);
  const start = lines.findIndex(l => l === 'TO');
  const end = lines.findIndex(l => /^Reference No\./.test(l));
  return [{
    date,
    amount,
    currency: pay[1],
    merchant: merchant.replace(/^%\s*/, '').trim(),
    raw: lines.slice(start >= 0 ? start : 0, end + 1).join('\n'),
    key: makeKey(date, amount, pay[1], account.slice(-4)),
  }];
}

// ---------- Jago payment ----------
// After htmlToText (in the plain-text version label and value share a line: "To | X 9360…"):
//   From
//   | 100000000000
//   To
//   | EXAMPLE MERCHANT
//   9360000000000000000
//   Amount
//   | Rp 30.000
//   Transaction Date
//   | 31 January 2026, 15:12 WIB
//   Transaction Status
//   | Successful
//   ...
//   Tip Amount
//   | Rp 0
// Older emails (2024–25): "You have sent your money and here are the details", "Rp199.900",
// "27 September 2024 13:14 WIB", From "XX • 100000000000", no Status/Tip rows.

function parseJago(t) {
  const field = name => ((t.match(new RegExp('^' + name + '\\s*\\|\\s*(.+)$', 'm')) || [])[1] || '').trim();
  const merchant = field('To').replace(/\s+\d{10,}$/, '').replace(/&amp;/g, '&'); // some are double-escaped
  const amt = field('Amount').match(/(Rp|IDR)\s*([\d.,]+)/);
  const tip = field('Tip Amount').match(/(Rp|IDR)\s*([\d.,]+)/);
  const dt = field('Transaction Date').match(/(\d{1,2}) (\w{3})\w* (\d{4}),? (\d{2}:\d{2})/);
  const status = field('Transaction Status');
  if (!merchant || !amt || !dt || (status && !/success/i.test(status))) return [];

  const date = `${dt[3]}-${MONTHS[dt[2].toUpperCase()]}-${dt[1].padStart(2, '0')}T${dt[4]}:00+07:00`;
  const amount = parseAmount(amt[2]) + (tip ? parseAmount(tip[2]) : 0);
  const start = t.search(/^From\b/m), end = t.search(/^Tip Amount.*(\n\|.*)?/m);
  const tipLine = (t.slice(end).match(/^Tip Amount.*(\n\|.*)?/) || [''])[0];
  return [{
    date,
    amount,
    currency: 'IDR',
    merchant: merchant.replace(/^%\s*/, ''),
    raw: (start >= 0 && end > start ? t.slice(start, end) + tipLine : t).trim(),
    key: makeKey(date, amount, 'IDR', field('From').replace(/\D/g, '').slice(-4)),
  }];
}

// ---------- Wise card ----------
// After htmlToText:
//   You spent 196,020 IDR at EXAMPLE MERCHANT.
//   This used 5.66 USD and 3.87 GBP from your Wise account.
// No time or card number in the body, so the email's timestamp is used.

function parseWise(t, msg) {
  const m = t.match(/You spent ([\d.,]+) ([A-Z]{3}) at (.+?)\.?\s*(?:\||$)/m);
  if (!m) return [];
  const date = new Date(msg.getDate().getTime() + 7 * 36e5).toISOString().slice(0, 19) + '+07:00';
  const amount = parseAmount(m[1]);
  const used = (t.match(/This used .+? from your Wise account\./) || [''])[0];
  return [{
    date,
    amount,
    currency: m[2],
    merchant: m[3].replace(/^%\s*/, '').trim(),
    raw: (m[0].replace(/\s*\|$/, '') + '\n' + used).trim(),
    key: makeKey(date, amount, m[2], ''),
  }];
}

const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
                 JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

// ---------- helpers ----------

/** Same transaction → same key, whichever email it came from. */
function makeKey(isoDate, amount, currency, last4) {
  return `${new Date(isoDate).toISOString().slice(0, 16)}Z|${amount}|${currency}|${last4}`;
}

/** "1.015.000,00" / "73,000.00" / "13,32" / "35.000" → number. */
function parseAmount(s) {
  s = String(s).replace(/[^\d.,]/g, '');
  const m = s.match(/^(.*)[.,](\d{1,2})$/); // last separator + 1–2 digits = decimals
  return m ? Number(m[1].replace(/[.,]/g, '') + '.' + m[2]) : Number(s.replace(/[.,]/g, ''));
}

function htmlToText(html) {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/\s+/g, ' ') // source line breaks mean nothing in HTML
    .replace(/<br\s*\/?>|<\/(p|div|tr|h\d|li|table)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .split('\n').map(l => l.replace(/\s+/g, ' ').replace(/(\s*\|\s*)+$/, '').trim())
    .filter(Boolean).join('\n');
}

// ---------- Notion ----------

function notion(path, method, body) {
  const res = UrlFetchApp.fetch('https://api.notion.com/v1/' + path, {
    method,
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + PropertiesService.getScriptProperties().getProperty('NOTION_TOKEN'),
      'Notion-Version': '2022-06-28',
    },
    payload: body ? JSON.stringify(body) : undefined,
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() >= 300) throw new Error(path + ' → ' + res.getContentText());
  Utilities.sleep(340); // stay under Notion's ~3 req/s
  return JSON.parse(res.getContentText());
}

const dbId = () => PropertiesService.getScriptProperties().getProperty('NOTION_DB_ID');
const text = s => ({ rich_text: [{ text: { content: String(s).slice(0, 2000) } }] });
const oneLine = s => String(s).split('\n').map(l => l.trim()).filter(Boolean).join(' | ');
const select = s => ({ select: { name: s } });

/** Gmail IDs and Keys of rows dated on/after `from` (paginated, 100 per request). */
function notionExisting(from) {
  const gmailIds = new Set(), keys = new Map(); // Key → row name
  let cursor;
  do {
    const r = notion(`databases/${dbId()}/query`, 'post', {
      filter: { property: 'Date', date: { on_or_after: from.toISOString() } },
      page_size: 100,
      start_cursor: cursor,
    });
    for (const p of r.results) {
      const t = prop => (p.properties[prop]?.rich_text || []).map(x => x.plain_text).join('');
      if (t('Gmail ID')) gmailIds.add(t('Gmail ID'));
      if (t('Key')) keys.set(t('Key'), (p.properties.Name?.title || []).map(x => x.plain_text).join(''));
    }
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return { gmailIds, keys };
}

function notionCreate(tx) {
  notion('pages', 'post', {
    parent: { database_id: dbId() },
    properties: {
      Name: { title: [{ text: { content: tx.merchant } }] },
      Amount: { number: tx.amount },
      Currency: select(tx.currency),
      Date: { date: { start: tx.date } },
      Month: select(tx.date.slice(0, 7)),
      'Paid with': select(tx.paidWith),
      'Gmail ID': text(tx.gmailId),
      Key: text(tx.key),
      'Raw Data': text(oneLine(tx.raw)),
      'FX Rate': { number: tx.fxRate || null },
      'Spend (IDR)': { number: spendIdr(tx.amount, tx.currency, tx.fxRate) },
    },
  });
}

// Rough IDR per unit, used when the email gives no rate (USD can use the last OCTO rate instead).
const DEFAULT_FX = { USD: 16500, EUR: 19000, GBP: 22000, SGD: 12700 };

/** Amount in whole rupiah. */
function spendIdr(amount, currency, fxRate) {
  if (currency === 'IDR' || !currency) return Math.round(amount);
  return Math.round(amount * (fxRate || DEFAULT_FX[currency] || 1));
}

/**
 * One-off: fill "Spend (IDR)" on rows where it's empty. Stops after ~5 minutes;
 * run again until it logs "All rows filled".
 */
function fillSpend() {
  const deadline = Date.now() + 5 * 60 * 1000;
  let filled = 0;
  while (Date.now() < deadline) {
    const r = notion(`databases/${dbId()}/query`, 'post', {
      filter: { property: 'Spend (IDR)', number: { is_empty: true } },
      page_size: 100,
    });
    if (!r.results.length) return console.log(`All rows filled (${filled} this run)`);
    for (const p of r.results) {
      if (Date.now() > deadline) break;
      const amount = p.properties.Amount.number || 0;
      const currency = p.properties.Currency.select?.name;
      const fx = p.properties['FX Rate'].number;
      notion('pages/' + p.id, 'patch', {
        properties: { 'Spend (IDR)': { number: spendIdr(amount, currency, fx) } },
      });
      filled++;
    }
  }
  console.log(`${filled} filled — run fillSpend again to continue`);
}

// ---------- one-time setup ----------

function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('sync').timeBased().everyMinutes(5).create();
}

function resetWatermark() {
  PropertiesService.getScriptProperties().deleteProperty('WATERMARK');
}
