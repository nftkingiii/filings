// Runs scenarios against the REAL EDGAR / GLEIF / quote / crypto APIs and prints what came back.
//   npm run live                 print results
//   npm run live -- --record     also write test/fixtures/recorded.json (trimmed copies of the live responses)
import { writeFileSync } from "node:fs";
import { createApp, defaultCtx } from "../src/app.ts";
import { recordingFetch, type Entry, type Scenario } from "../test/replay.ts";

const SCENARIOS: { name: string; path: string; query: Record<string, string> }[] = [
  { name: "financials AAPL", path: "/financials", query: { asset: "AAPL" } },
  { name: "financials name Microsoft", path: "/financials", query: { asset: "Microsoft" } },
  { name: "financials two classes Alphabet", path: "/financials", query: { asset: "Alphabet Inc." } },
  { name: "financials Berkshire classes differ", path: "/financials", query: { asset: "Berkshire Hathaway" } },
  { name: "financials unknown ticker", path: "/financials", query: { asset: "ZZZQX" } },
  { name: "financials unknown company", path: "/financials", query: { asset: "Quuxbarbaz Holdings Intergalactic" } },
  { name: "financials ambiguous Goldman Sachs", path: "/financials", query: { asset: "Goldman Sachs" } },
  { name: "financials bitcoin", path: "/financials", query: { asset: "Bitcoin" } },
  { name: "filings Apple 10-K 12 months", path: "/filings", query: { entity: "Apple Inc.", period: "last 12 months", form: "10-K" } },
  { name: "filings Tesla 8-K from text", path: "/filings", query: { entity: "Tesla 8-K", period: "last 90 days" } },
  { name: "filings Apple 10-Q latest", path: "/filings", query: { entity: "AAPL", period: "latest", form: "10-Q" } },
  { name: "filings Apple 20-F not filed", path: "/filings", query: { entity: "Apple", period: "last 12 months", form: "20-F" } },
  { name: "filings Apple 10-K 2019 old period", path: "/filings", query: { entity: "AAPL", period: "2019", form: "10-K" } },
  { name: "filings unknown ticker", path: "/filings", query: { entity: "ticker ZZZQX", period: "last year", form: "10-K" } },
  { name: "filings bad period", path: "/filings", query: { entity: "AAPL", period: "whenever the moon is full", form: "10-K" } },
  { name: "registry Apple Inc US", path: "/registry", query: { company: "Apple Inc.", jurisdiction: "US" } },
  { name: "registry Apple Inc California", path: "/registry", query: { company: "Apple Inc.", jurisdiction: "California" } },
  { name: "registry Tesco PLC GB", path: "/registry", query: { company: "Tesco PLC", jurisdiction: "United Kingdom" } },
  { name: "registry ambiguous Tesco", path: "/registry", query: { company: "Tesco", jurisdiction: "GB" } },
  { name: "registry LEI direct", path: "/registry", query: { company: "HWUPKR0MPOU8FGXBT394", jurisdiction: "US" } },
  { name: "registry lapsed LEI", path: "/registry", query: { company: "APPLE QUEST, INC.", jurisdiction: "US-MI" } },
  { name: "registry retired entity", path: "/registry", query: { company: "TESCO TREASURY SERVICES PLC", jurisdiction: "GB" } },
  { name: "registry unknown company", path: "/registry", query: { company: "Quuxbarbaz Holdings Intergalactic", jurisdiction: "US" } },
  { name: "registry wrong jurisdiction", path: "/registry", query: { company: "HWUPKR0MPOU8FGXBT394", jurisdiction: "DE" } },
];

const KEEP_NAMES = /apple|alphabet|microsoft|berkshire|tesla|quux|goldman/i;
const FACT_TAGS = new Set([
  "Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueNet",
  "RevenuesNetOfInterestExpense", "NetIncomeLoss", "ProfitLoss", "EarningsPerShareDiluted", "EarningsPerShareBasic", "EntityCommonStockSharesOutstanding", "CommonStockSharesOutstanding",
]);

/** Keep fixtures small: only the parts of each live document the miner reads. */
function trim(url: string, body: string): string {
  try {
    const j = JSON.parse(body);
    if (url.endsWith("company_tickers.json")) {
      const rows = Object.values(j) as any[];
      const kept = rows.filter((r) => KEEP_NAMES.test(r.title) || ["AAPL", "MSFT", "TSLA", "GOOGL", "GOOG", "BRK-A", "BRK-B"].includes(r.ticker));
      return JSON.stringify(Object.fromEntries(kept.map((r, i) => [String(i), r])));
    }
    if (url.includes("/api/xbrl/companyfacts/")) {
      const out: any = { cik: j.cik, entityName: j.entityName, facts: {} };
      for (const ns of Object.keys(j.facts)) {
        out.facts[ns] = {};
        for (const [tag, v] of Object.entries<any>(j.facts[ns])) {
          if (!FACT_TAGS.has(tag)) continue;
          const units: any = {};
          for (const [u, rows] of Object.entries<any[]>(v.units)) units[u] = rows.filter((r) => r.end >= "2023-01-01");
          out.facts[ns][tag] = { units };
        }
      }
      return JSON.stringify(out);
    }
    if (url.includes("/submissions/CIK") && Array.isArray(j.accessionNumber)) return body; // older-history file: already just rows
    if (url.includes("/submissions/CIK")) {
      const r = j.filings?.recent;
      if (r && r.accessionNumber) {
        // keep the newest 400 rows and every 10-K / 10-Q / 8-K, whatever their age
        const idx = r.accessionNumber.map((_: unknown, i: number) => i).filter((i: number) => i < 400 || /^(10-K|10-Q|8-K|20-F)/.test(r.form[i]));
        for (const k of Object.keys(r)) r[k] = idx.map((i: number) => r[k][i]);
      }
      if (j.filings) j.filings.files = j.filings.files ?? [];
      return JSON.stringify({ name: j.name, cik: j.cik, tickers: j.tickers, filings: j.filings });
    }
    return body;
  } catch {
    return body;
  }
}

async function main() {
  const record = process.argv.includes("--record");
  const out: Scenario[] = [];
  for (const s of SCENARIOS) {
    const entries: Record<string, Entry> = {};
    const now = Date.now();
    const ctx = { ...defaultCtx(), fetch: recordingFetch(defaultCtx().fetch, entries), now: () => now };
    const t0 = performance.now();
    const r = await createApp(ctx)(s.path, new URLSearchParams(s.query));
    const ms = Math.round(performance.now() - t0);
    const b = r.body;
    const brief = r.status === 200 ? String(b.answer).slice(0, 230) : JSON.stringify(b).slice(0, 330);
    console.log(`[${r.status}] ${s.name} (${ms} ms)\n      ${brief}`);
    for (const [k, e] of Object.entries(entries)) e.body = trim(k.split(" ")[1]!, e.body);
    out.push({ ...s, now, entries, status: r.status, body: r.body });
    await new Promise((res) => setTimeout(res, 400)); // stay well under SEC's 10 requests/second
  }
  if (record) {
    writeFileSync(new URL("../test/fixtures/recorded.json", import.meta.url), JSON.stringify(out));
    console.log(`wrote ${out.length} scenarios`);
  }
}
await main();
