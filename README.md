# email2notion

Google Apps Script that copies bank transaction emails (Gmail label `Transaction`) into a Notion spending database every 5 minutes.

## Supported banks

| Bank | Card | QR | Transfers / payments | Refunds | Currencies | Notes |
|---|:---:|:---:|:---:|:---:|---|---|
| OCTO (CIMB Niaga) | ✓ | ✓ | ✓ | ✓ | IDR, USD | Also top-ups and fees |
| Jenius Debit | ✓ | | | | IDR, USD | |
| Jenius CC | ✓ | | | ✓ | Any | Refund = cancelled transaction |
| OCBC | | ✓ | | | IDR | Tip included |
| Jago | | ✓ | ✓ | | IDR | Tip included, failed skipped |
| Wise | ✓ | | | | Any | Time = email time |

Refunds become negative rows.
Foreign amounts are converted to IDR at the email's rate, the last OCTO rate (USD), or the rough rates in `DEFAULT_FX`.

## Setup

```sh
npx @google/clasp login
npx @google/clasp create-script --type standalone --title email2notion
git checkout appsscript.json   # create-script overwrites it
npx @google/clasp push --force
```

In the Apps Script editor → **Project Settings → Script Properties**:

- `NOTION_TOKEN`: integration secret (also connect the integration to the Notion page)
- `NOTION_DB_ID`: the Notion database ID

Then run `installTrigger` once.

## Functions

- `sync`: import new emails
- `installTrigger`: run `sync` every 5 minutes
- `resetWatermark`: re-scan the last 100 emails (existing rows are skipped)
- `backfill`: import older emails (see below)
- `fillSpend`: one-off, fill empty `Spend (IDR)` values (run again until "All rows filled")

## Backfill

Set the bank and start date in `Code.gs`, push, then run `backfill`:

```js
const BACKFILL = { bank: 'Jago', start: '2026-01-01' }; // bank: 'OCTO' | 'Jenius CC' | 'OCBC' | 'Jago' | 'Wise' | 'Jenius Debit' | '' (all)
```

Each run stops after ~5 minutes; run it again to continue until the log says `Backfill finished`.
Rows already in Notion are skipped, and the `sync` watermark isn't touched.

## Adding a bank

Add an entry to `PARSERS` in `Code.gs` with a `detect` and a `parse` function
(and optionally `search`, Gmail search terms that make `backfill` faster).
