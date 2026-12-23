// Runs scenarios against the REAL EDGAR / GLEIF / quote / crypto APIs and prints what came back.
//   npm run live                 print results
//   npm run live -- --record     also write test/fixtures/recorded.json (trimmed copies of the live responses)
import { readFileSync, writeFileSync } from "node:fs";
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
  { name: "financials market Qatar", path: "/financials", query: { asset: "Qatar" } },
  { name: "financials market Japan", path: "/financials", query: { asset: "Japan" } },
  { name: "financials token Render Token (RENDER)", path: "/financials", query: { asset: "Render Token (RENDER)" } },
  { name: "financials company Apple Inc. (AAPL)", path: "/financials", query: { asset: "Apple Inc. (AAPL)" } },
  { name: "financials market phrase US stock market", path: "/financials", query: { asset: "United States stock market" } },
  { name: "financials market world", path: "/financials", query: { asset: "market cap of the world" } },
  { name: "financials market no figure", path: "/financials", query: { asset: "Bhutan" } },
  { name: "financials token Bittensor (TAO)", path: "/financials", query: { asset: "Bittensor (TAO)" } },
  { name: "financials token by name Aave", path: "/financials", query: { asset: "Aave" } },
  { name: "financials table token Chainlink (LINK)", path: "/financials", query: { asset: "Chainlink (LINK)" } },
  { name: "financials company Microsoft (MSFT)", path: "/financials", query: { asset: "Microsoft (MSFT)" } },
  { name: "financials token VeChain (VET)", path: "/financials", query: { asset: "VeChain (VET)" } },
  { name: "financials token Ripple (XRP)", path: "/financials", query: { asset: "Ripple (XRP)" } },
  { name: "financials token Polygon (MATIC/POL)", path: "/financials", query: { asset: "Polygon (MATIC/POL)" } },
  { name: "financials token Toncoin (TON)", path: "/financials", query: { asset: "Toncoin (TON)" } },
  { name: "financials token Uniswap (UNI)", path: "/financials", query: { asset: "Uniswap (UNI)" } },
  { name: "financials table Polygon (MATIC)", path: "/financials", query: { asset: "Polygon (MATIC)" } },
  { name: "financials company Vermilion Energy (VET)", path: "/financials", query: { asset: "Vermilion Energy (VET)" } },
  { name: "financials company Google (GOOGL)", path: "/financials", query: { asset: "Google (GOOGL)" } },
  { name: "financials mismatch Banana Republic (VET)", path: "/financials", query: { asset: "Banana Republic (VET)" } },
  { name: "financials market Hong Kong SAR, China", path: "/financials", query: { asset: "Hong Kong SAR, China" } },
  { name: "financials nothing matches", path: "/financials", query: { asset: "Zzqxv Nonexistent Thing (ZZQXV)" } },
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
  { name: "vendor Apple EIN matches", path: "/vendor-verify", query: { vendor: "Apple Inc.", vat_number: "94-2404110" } },
  { name: "vendor Apple wrong EIN", path: "/vendor-verify", query: { vendor: "Apple Inc.", vat_number: "12-3456789" } },
  { name: "vendor Apple no tax id", path: "/vendor-verify", query: { vendor: "AAPL", vat_number: "" } },
  { name: "vendor Apple LEI as id", path: "/vendor-verify", query: { vendor: "Apple", vat_number: "HWUPKR0MPOU8FGXBT394" } },
  { name: "vendor EU VAT not verifiable", path: "/vendor-verify", query: { vendor: "Apple Inc.", vat_number: "IE9700053D" } },
  { name: "vendor retired entity", path: "/vendor-verify", query: { vendor: "TESCO TREASURY SERVICES PLC", vat_number: "" } },
  { name: "vendor ambiguous Goldman Sachs", path: "/vendor-verify", query: { vendor: "Goldman Sachs", vat_number: "13-4019460" } },
  { name: "vendor unknown", path: "/vendor-verify", query: { vendor: "Quuxbarbaz Holdings Intergalactic", vat_number: "123456789" } },
  { name: "identity Apple", path: "/identity", query: { company: "Apple Inc." } },
  { name: "identity headcount NVDA", path: "/identity", query: { company: "NVDA" } },
  { name: "identity no Wikidata item", path: "/identity", query: { company: "Apple Hospitality REIT" } },
  { name: "identity Wikidata item without P1128", path: "/identity", query: { company: "Plug Power" } },
  { name: "identity ticker MSFT", path: "/identity", query: { company: "MSFT" } },
  { name: "identity not an SEC registrant (GLEIF only)", path: "/identity", query: { company: "Tesco PLC" } },
  { name: "identity domain nvidia.com", path: "/identity", query: { company: "nvidia.com" } },
  { name: "identity domain siemens.com", path: "/identity", query: { company: "siemens.com" } },
  { name: "identity domain atlascopcogroup.com", path: "/identity", query: { company: "atlascopcogroup.com" } },
  { name: "identity domain no company at all", path: "/identity", query: { company: "zzqxv-nonexistent-example.com" } },
  { name: "identity private company Piedmont Airlines", path: "/identity", query: { company: "Piedmont Airlines" } },
  { name: "identity fund with jurisdiction in brackets", path: "/identity", query: { company: "NB Secondary Opportunities Offshore EU Fund VI-Euro SCSp (Luxembourg)" } },
  { name: "identity Enel S.p.A.", path: "/identity", query: { company: "Enel S.p.A." } },
  { name: "registry French company from the national register", path: "/registry", query: { company: "CHAMAND PIERRE PLOMBERIE", jurisdiction: "France" } },
  { name: "registry fund with jurisdiction in brackets", path: "/registry", query: { company: "NB Secondary Opportunities Offshore EU Fund VI-Euro SCSp (Luxembourg)" } },
  { name: "filings NEXT PLC is not an SEC registrant", path: "/filings", query: { entity: "NEXT PLC", period: "2024" } },
  { name: "registry Siemens AG abbreviation of Aktiengesellschaft", path: "/registry", query: { company: "Siemens AG", jurisdiction: "Germany" } },
  { name: "registry Siemens Energy AG is a different company", path: "/registry", query: { company: "Siemens Energy AG", jurisdiction: "Germany" } },
  { name: "registry SAP SE Germany", path: "/registry", query: { company: "SAP SE", jurisdiction: "Germany" } },
  { name: "vendor SAP SE with a valid German VAT number", path: "/vendor-verify", query: { vendor: "SAP SE", vat_number: "DE143454214" } },
  { name: "vendor SAP SE with an inactive German VAT number", path: "/vendor-verify", query: { vendor: "SAP SE", vat_number: "DE123456789" } },
  { name: "vendor SAP SE with a UK VAT number cannot be checked", path: "/vendor-verify", query: { vendor: "SAP SE", vat_number: "GB123456789" } },
  { name: "vendor Siemens AG with a valid German VAT number", path: "/vendor-verify", query: { vendor: "Siemens AG", vat_number: "DE129274202" } },
  { name: "registry company registered outside the asked jurisdiction (Tesla Delaware)", path: "/registry", query: { company: "Tesla, Inc.", jurisdiction: "Delaware" } },
  { name: "registry native-script legal name found through other names (Toyota)", path: "/registry", query: { company: "Toyota Motor Corporation", jurisdiction: "Japan" } },
  { name: "registry accents and a legal form the register omits (LVMH SE)", path: "/registry", query: { company: "LVMH Moët Hennessy Louis Vuitton SE", jurisdiction: "France" } },
  { name: "identity domain whose first Wikidata hit is a subsidiary (microsoft.com)", path: "/identity", query: { company: "microsoft.com" } },
  { name: "identity domain of a foreign filer (toyota.co.jp)", path: "/identity", query: { company: "toyota.co.jp" } },
  { name: "financials ADR filer gets no invented market cap (Toyota)", path: "/financials", query: { asset: "Toyota" } },
  { name: "identity bare name prefers the group parent (Atlas Copco)", path: "/identity", query: { company: "Atlas Copco" } },
  { name: "identity legal form keeps the right entity (Atlas Copco AB)", path: "/identity", query: { company: "Atlas Copco AB" } },
  { name: "identity form written in front of the name (Volvo)", path: "/identity", query: { company: "Volvo" } },
  { name: "identity SEC place code shown as a place (Shopify)", path: "/identity", query: { company: "Shopify" } },
  { name: "identity Nordic legal forms (Novo Nordisk A/S)", path: "/identity", query: { company: "Novo Nordisk A/S" } },
  { name: "identity Nordic legal forms (Nokia Oyj)", path: "/identity", query: { company: "Nokia Oyj" } },
  { name: "vendor not in any register", path: "/vendor-verify", query: { vendor: "Quuxbarbaz Holdings Intergalactic", vat_number: "GB123456789" } },
  { name: "identity unknown", path: "/identity", query: { company: "Quuxbarbaz Holdings Intergalactic" } },
];

const KEEP_NAMES = /shopify|novo nordisk|equinor|sap se|siemens|toyota|lvmh|tesla|apple|alphabet|microsoft|berkshire|tesla|quux|goldman|nvidia|plug power|vermilion/i;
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
      const { filings: _drop, ...profile } = j; // keep the identity fields (ein, sic, addresses) the vendor and identity routes read
      return JSON.stringify({ ...profile, filings: j.filings });
    }
    return body;
  } catch {
    return body;
  }
}

async function main() {
  const record = process.argv.includes("--record");
  // --only <prefix> runs just the scenarios whose name starts with it and merges them into the recorded file
  const onlyAt = process.argv.indexOf("--only");
  const only = onlyAt > 0 ? process.argv[onlyAt + 1]! : null;
  const out: Scenario[] = [];
  for (const s of SCENARIOS) {
    if (only && !s.name.startsWith(only)) continue;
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
    const file = new URL("../test/fixtures/recorded.json", import.meta.url);
    const merged: Scenario[] = only ? (JSON.parse(readFileSync(file, "utf8")) as Scenario[]).filter((x) => !out.some((o) => o.name === x.name)) : [];
    writeFileSync(file, JSON.stringify([...merged, ...out]));
    console.log(`wrote ${out.length} scenarios (${merged.length + out.length} in file)`);
  }
}
await main();
