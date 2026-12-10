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
    .filter(m => m.getDate().getTime() > since)
    .sort((a, b) => a.getDate() - b.getDate());
  if (!messages.length) return console.log('Nothing new');

  // One Notion read to dedupe against, instead of a query per email/row.
  const existing = notionExisting(new Date(messages[0].getDate() - 15 * 864e5));
  let created = 0;
  for (const msg of messages) {
    if (existing.gmailIds.has(msg.getId())) {
      console.log('Already imported: ' + msg.getSubject());
    } else {
      fxSeen = 0;
      const parsed = parseMessage(msg);
      if (fxSeen) props.setProperty('LAST_FX_RATE', String(fxSeen));
      if (!parsed) {
        console.warn('Unrecognised format: ' + msg.getSubject());
      } else {
        if (!parsed.txs.length) console.log(`No spending (${parsed.source}): ${msg.getSubject()}`);
        for (const tx of parsed.txs) {
          if (existing.keys.has(tx.key)) { console.log('Exists: ' + tx.merchant); continue; }
          if (tx.currency === 'USD' && !tx.fxRate) tx.fxRate = Number(props.getProperty('LAST_FX_RATE')) || null;
          notionCreate({ ...tx, paidWith: parsed.source, gmailId: msg.getId() });
          existing.keys.add(tx.key);
          created++;
          console.log(`Created (${parsed.source}): ${tx.merchant} ${tx.amount} ${tx.currency}`);
        }
      }
    }
    props.setProperty('WATERMARK', String(msg.getDate().getTime()));
  }
  console.log(`Done: ${created} created`);
}

// ---------- format detection ----------
// Each parser says whether an email is "its" format by looking at the content, then parses it.
// To support a new bank, add an entry here. `source` becomes the "Paid with" value.

const PARSERS = [
  { source: 'OCTO',      detect: t => /Time \(WIB\) \| Amount \|/.test(t), parse: parseOcto },
  { source: 'Jenius CC', detect: t => /Card number:/.test(t) && /Merchant:/.test(t) && /Total:/.test(t),
    parse: parseJenius },
];

/** { source, txs } for the first parser that recognises the email, or null. */
function parseMessage(msg) {
  const html = msg.getBody();
  const texts = [html ? htmlToText(html) : '', maskNumbers(msg.getPlainBody() || '')].filter(Boolean);
  for (const p of PARSERS) {
    const t = texts.find(p.detect);
    if (t) return { source: p.source, txs: p.parse(t) };
  }
  return null;
}

// ---------- OCTO (CIMB OCTO tracker) ----------
// HTML table "Time (WIB) | Amount | [Balance |] Description"; after htmlToText each transaction is:
//   2026-01-31 11:20 | -US$10,00 | OVERBOOKING
//   ATM Master 3DSEXAMPLE MERCHANT
//   ••••0000 ••••0000 USD
// ...followed by "Account ••••0000 (OCTO Savers USD)". Times are WIB (+07:00).

// Some emails have an extra Balance column between Amount and Description.
const OCTO_ROW =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) \| ([+-])(Rp|US\$)\s?([\d.]+,\d{2})(?: \| -?(?:Rp|US\$)\s?[\d.]+,\d{2})? \| (.*)$/;

function parseOcto(t) {
  const lines = t.split('\n');
  const accountLine = lines.find(l => /^Account /.test(l)) || '';
  const last4 = (accountLine.match(/(\d{4})\b/) || [])[1] || '';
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
//   FX US$1,00 → Rp 18.355,00 @ 18.355 (from ••••0000)  (IDR side of a USD→IDR conversion)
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
//   Card number: ••••0000
//   Merchant: % EXAMPLE MERCHANT ID
//   Transaction date & time: 31 JAN 2026 07:40:04 WIB
//   Total: IDR 50,000.00
// (in the HTML version labels and values may be separated by " | ")

function parseJenius(t) {
  const field = name => (t.match(new RegExp(name + ':\\s*(?:\\|\\s*)?(.+)')) || [])[1];
  const card = ((field('Card number') || '').match(/(\d{4})\b/) || [])[1] || '';
  const merchant = field('Merchant');
  const dt = (field('Transaction date & time') || '').match(/(\d{1,2}) (\w{3}) (\d{4}) (\d{2}:\d{2})/);
  const total = (field('Total') || '').match(/([A-Z]{3})\s*([\d.,]+)/);
  if (!merchant || !dt || !total) return [];

  const months = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
                   JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
  const date = `${dt[3]}-${months[dt[2].toUpperCase()]}-${dt[1].padStart(2, '0')}T${dt[4]}:00+07:00`;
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

/** Keeps only the last 4 digits of long account/card/reference numbers. */
function maskNumbers(s) {
  return s.replace(/\d[\d*xX]{7,}/g, m => '••••' + m.slice(-4));
}

function htmlToText(html) {
  return maskNumbers(html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/\s+/g, ' ') // source line breaks mean nothing in HTML
    .replace(/<br\s*\/?>|<\/(p|div|tr|h\d|li|table)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .split('\n').map(l => l.replace(/\s+/g, ' ').replace(/(\s*\|\s*)+$/, '').trim())
    .filter(Boolean).join('\n'));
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
  const gmailIds = new Set(), keys = new Set();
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
      if (t('Key')) keys.add(t('Key'));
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
    },
  });
}

// ---------- one-time setup ----------

function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('sync').timeBased().everyMinutes(5).create();
}

function resetWatermark() {
  PropertiesService.getScriptProperties().deleteProperty('WATERMARK');
}
