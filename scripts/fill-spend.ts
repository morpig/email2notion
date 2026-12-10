// One-off: fill empty "Spend (IDR)" values in the Notion Spending database.
// Same rule as spendIdr() in Code.gs: round(amount × FX rate), USD without a rate → 16,500.
//
//   NOTION_TOKEN=secret_xxx NOTION_DB_ID=<id> deno run --allow-net --allow-env scripts/fill-spend.ts
//
// Safe to re-run: it only touches rows where Spend (IDR) is empty.

const TOKEN = Deno.env.get("NOTION_TOKEN");
const DB = Deno.env.get("NOTION_DB_ID");
if (!TOKEN || !DB) throw new Error("Set NOTION_TOKEN and NOTION_DB_ID");

const DEFAULT_FX: Record<string, number> = { USD: 16500, EUR: 19000, GBP: 22000, SGD: 12700 };
const WORKERS = 3; // Notion allows ~3 requests/second on average

const spendIdr = (amount: number, currency?: string, fx?: number | null) =>
  Math.round(amount * (!currency || currency === "IDR" ? 1 : fx || DEFAULT_FX[currency] || 1));

async function notion(path: string, method: string, body?: unknown): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`https://api.notion.com/v1/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return res.json();
    const text = await res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 6) {
      const wait = Number(res.headers.get("retry-after") || attempt) * 1000;
      console.warn(`  ${res.status} on ${path}, retrying in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    throw new Error(`${method} ${path} → ${res.status} ${text}`);
  }
}

const started = Date.now();
let filled = 0, failed = 0;

while (true) {
  // Always the first page: filled rows drop out of the filter.
  const page = await notion(`databases/${DB}/query`, "POST", {
    filter: { property: "Spend (IDR)", number: { is_empty: true } },
    page_size: 100,
  });
  if (!page.results.length) break;

  const queue = [...page.results];
  const before = filled + failed;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    for (let p; (p = queue.shift());) {
      const props = p.properties;
      const amount = props.Amount?.number ?? 0;
      const currency = props.Currency?.select?.name;
      const fx = props["FX Rate"]?.number;
      const name = props.Name?.title?.map((t: any) => t.plain_text).join("") ?? p.id;
      const spend = spendIdr(amount, currency, fx);
      try {
        await notion(`pages/${p.id}`, "PATCH", { properties: { "Spend (IDR)": { number: spend } } });
        filled++;
        console.log(`[${filled}] ${props.Date?.date?.start?.slice(0, 10) ?? "?"}  ${name}  ${amount} ${currency ?? ""} → ${spend.toLocaleString("en-US")}`);
      } catch (e) {
        failed++;
        console.error(`FAILED ${name}: ${(e as Error).message}`);
      }
    }
  }));
  if (filled + failed === before) break; // nothing progressed
  if (failed) { console.error(`${failed} failures — stopping so they don't repeat forever`); break; }
}

console.log(`Done: ${filled} filled, ${failed} failed in ${Math.round((Date.now() - started) / 1000)}s`);
