import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { createApp } from "../src/app.ts";
import { coreName, normName } from "../src/core.ts";
import { normForm, splitEntity } from "../src/filings.ts";
import { parsePeriod } from "../src/period.ts";
import { parseJurisdiction } from "../src/registry.ts";
import { explain } from "../src/explain.ts";
import { marketKey } from "../src/markets.ts";
import { cryptoSignal, resembles } from "../src/resemble.ts";
import { splitAsset } from "../src/tokens.ts";
import { createWikidata } from "../src/wikidata.ts";
import { ctxFor, replayFetch, type Scenario } from "./replay.ts";

const recorded: Scenario[] = JSON.parse(readFileSync(new URL("./fixtures/recorded.json", import.meta.url), "utf8"));

async function replay(name: string) {
  const s = recorded.find((x) => x.name === name);
  assert.ok(s, `no recorded scenario ${name}`);
  const { fetch, misses } = replayFetch(s.entries);
  const r = await createApp(ctxFor(fetch, s.now))(s.path, new URLSearchParams(s.query));
  return { s, r, misses };
}

test("every recorded live scenario replays to the same answer with no unrecorded request", async () => {
  assert.ok(recorded.length >= 20);
  for (const s of recorded) {
    const { r, misses } = await replay(s.name);
    assert.equal(r.status, s.status, s.name);
    assert.deepEqual(r.body, s.body, s.name);
    assert.deepEqual(misses, [], s.name);
  }
});

test("every successful reply has a readable answer, a confidence and a reason", async () => {
  let n = 0;
  for (const s of recorded) {
    if (s.status !== 200) continue;
    const { r } = await replay(s.name);
    assert.ok((r.body.answer as string).length > 20, s.name);
    assert.ok(!/undefined|NaN|null/.test(r.body.answer as string), `${s.name}: ${r.body.answer}`);
    assert.ok(!/undefined|NaN/.test(r.body.reason as string), s.name);
    assert.ok((r.body.confidence as number) > 0 && (r.body.confidence as number) <= 1, s.name);
    n++;
  }
  assert.ok(n >= 15);
});

// ---- FINANCIAL_DATA_GENERAL ----

test("financials: ticker gives market cap, annual figures, period and accession", async () => {
  const { r } = await replay("financials AAPL");
  assert.equal(r.status, 200);
  assert.equal(r.body.ticker, "AAPL");
  assert.equal(typeof r.body.market_cap_usd, "number");
  assert.equal(r.body.market_cap_usd, Math.round((r.body.shares_outstanding as number) * (r.body.price_usd as number)));
  assert.equal(typeof r.body.revenue_usd, "number");
  assert.equal(typeof r.body.net_income_usd, "number");
  assert.equal(typeof r.body.eps_diluted, "number");
  assert.match(String(r.body.accession_number), /^\d{10}-\d\d-\d{6}$/);
  assert.ok(String(r.body.metrics).includes(String(r.body.accession_number)));
  assert.equal(r.body.form, "10-K");
});

test("financials: a company name resolves to its registrant", async () => {
  const { r } = await replay("financials name Microsoft");
  assert.equal(r.status, 200);
  assert.equal(r.body.ticker, "MSFT");
  assert.equal(r.body.cik, 789019);
});

test("financials: Alphabet falls back to the balance-sheet share count when there is no cover-page tag", async () => {
  const { r } = await replay("financials two classes Alphabet");
  assert.equal(r.status, 200);
  assert.equal(r.body.shares_source, "balance sheet");
});

test("financials: a stale share series is refused instead of giving a wrong market cap", async () => {
  const { r } = await replay("financials Berkshire classes differ");
  assert.equal(r.status, 200); // a well-formed question gets a plain "could not establish it", not a refusal
  assert.equal(r.body.found, false);
  assert.equal(r.body.reason_code, "no_current_shares_outstanding");
  assert.equal(r.body.market_cap_usd, null);
  assert.match(String(r.body.answer), /Could not establish/);
  assert.ok((r.body.confidence as number) <= 0.2);
});

test("financials: an ambiguous company name answers the closest registrant and names the others (Goldman Sachs)", async () => {
  const { r } = await replay("financials ambiguous Goldman Sachs");
  assert.equal(r.status, 200);
  assert.match(String(r.body.asset), /Goldman Sachs Group/i);
  assert.ok((r.body.alternatives as string[]).length >= 2);
  assert.ok((r.body.alternatives as string[]).some((c) => /GOLDMAN SACHS BDC/i.test(c)));
  assert.equal(typeof r.body.market_cap_usd, "number");
  assert.match(String(r.body.answer), /Other registrants share this name/);
});

test("financials: unknown ticker and unknown company are refused", async () => {
  const t = await replay("financials unknown ticker");
  for (const [x, code] of [[t, "unknown_ticker"], [await replay("financials unknown company"), "unknown_company"]] as const) {
    assert.equal(x.r.status, 200);
    assert.equal(x.r.body.found, false);
    assert.equal(x.r.body.reason_code, code);
    assert.equal(x.r.body.market_cap_usd, null);
    assert.ok((x.r.body.confidence as number) <= 0.2);
  }
});

test("financials: crypto market cap carries a cross-check", async () => {
  const { r } = await replay("financials bitcoin");
  assert.equal(r.status, 200);
  assert.equal(r.body.asset_type, "crypto");
  assert.ok((r.body.market_cap_usd as number) > 1e11);
  assert.ok(r.body.cross_check_difference_pct != null);
});

// ---- REGULATORY_FILING_MONITOR_GENERAL ----

test("filings: lists the 10-K with date, period, accession and link", async () => {
  const { r } = await replay("filings Apple 10-K 12 months");
  assert.equal(r.status, 200);
  assert.equal(r.body.filing_count, 1);
  assert.equal(r.body.filed, true);
  assert.match(String(r.body.latest_accession), /^0000320193-\d\d-\d{6}$/);
  assert.match(String(r.body.latest_filing_date), /^\d{4}-\d\d-\d\d$/);
  assert.ok((r.body.urls as string[])[0]!.startsWith("https://www.sec.gov/Archives/edgar/data/320193/"));
  assert.equal((r.body.filings as string[]).length, (r.body.urls as string[]).length);
});

test("filings: a form not yet filed returns a count of zero and the last one before the window", async () => {
  const { r } = await replay("filings Apple 20-F not filed");
  assert.equal(r.status, 200);
  assert.equal(r.body.filing_count, 0);
  assert.equal(r.body.filed, false);
  assert.deepEqual(r.body.filings, []);
  assert.equal(r.body.latest_accession, null);
});

test("filings: the form can be written into the entity, and a year works as a period", async () => {
  const t = await replay("filings Tesla 8-K from text");
  assert.equal(t.r.body.form, "8-K");
  assert.ok((t.r.body.filing_count as number) >= 1);
  const o = await replay("filings Apple 10-K 2019 old period");
  assert.equal(o.r.body.filing_count, 1);
  assert.equal(o.r.body.latest_filing_date, "2019-10-31");
});

test("filings: latest returns only the newest match", async () => {
  const { r } = await replay("filings Apple 10-Q latest");
  assert.equal(r.body.filing_count, 1);
  assert.equal(r.body.form, "10-Q");
});

test("filings: unknown ticker and unparseable period are refused", async () => {
  const t = await replay("filings unknown ticker");
  assert.equal(t.r.status, 200);
  assert.equal(t.r.body.found, false);
  assert.equal(t.r.body.filing_count, 0);
  assert.match(String(t.r.body.note), /ticker list trades under ZZZQX/);
  const p = await replay("filings bad period");
  assert.equal(p.r.status, 400);
  assert.equal(p.r.body.error, "unknown_period");
});

test("period parser covers the usual wordings relative to a fixed date", () => {
  const now = Date.UTC(2026, 11, 17);
  assert.deepEqual(parsePeriod("last 12 months", now), { start: "2025-12-18", end: "2026-12-17", label: "last 12 months", latest: false });
  assert.equal(parsePeriod("Q3 2025", now).start, "2025-07-01");
  assert.equal(parsePeriod("Q3 2025", now).end, "2025-09-30");
  assert.equal(parsePeriod("2025", now).end, "2025-12-31");
  assert.equal(parsePeriod("2026", now).end, "2026-12-17");
  assert.equal(parsePeriod("2025-01-01 to 2025-06-30", now).end, "2025-06-30");
  assert.equal(parsePeriod("since 2024-01-01", now).start, "2024-01-01");
  assert.equal(parsePeriod("latest", now).latest, true);
  assert.equal(parsePeriod("last two years", now).start, "2024-12-18");
  assert.throws(() => parsePeriod("2031", now), /period_in_future/);
});

test("form names are normalised to EDGAR's spelling", () => {
  assert.equal(normForm("10k"), "10-K");
  assert.equal(normForm("form 10-q"), "10-Q");
  assert.equal(normForm("def14a"), "DEF 14A");
  assert.equal(normForm("8k/a"), "8-K/A");
  assert.deepEqual(splitEntity("Apple 10-K filings"), { company: "Apple filings", form: "10-K" });
  assert.equal(splitEntity("Tesla annual report").form, "10-K");
});

// ---- CORPORATE_REGISTRY_LOOKUP_GENERAL ----

test("registry: Apple Inc. returns the LEI record with flat scored fields", async () => {
  const { r } = await replay("registry Apple Inc US");
  assert.equal(r.status, 200);
  assert.equal(r.body.legal_name, "Apple Inc.");
  assert.equal(r.body.registration_id, "HWUPKR0MPOU8FGXBT394");
  assert.equal(r.body.active, true);
  assert.equal(r.body.jurisdiction, "US-CA");
  assert.equal(r.body.incorporated, "1977-01-03");
  assert.match(String(r.body.registered_address), /Glendale/);
  for (const k of ["legal_name", "registration_id", "active", "jurisdiction", "registered_address", "incorporated"]) {
    assert.notEqual(typeof r.body[k], "object", k);
  }
});

test("registry: a state name or a LEI gives the same entity", async () => {
  const a = await replay("registry Apple Inc California");
  const b = await replay("registry LEI direct");
  assert.equal(a.r.body.lei, b.r.body.lei);
  assert.equal(b.r.body.matched_by, "lei");
});

test("registry: a lapsed LEI is reported as lapsed while the entity stays active", async () => {
  const { r } = await replay("registry lapsed LEI");
  assert.equal(r.status, 200);
  assert.equal(r.body.lei_status, "LAPSED");
  assert.equal(r.body.entity_status, "ACTIVE");
  assert.equal(r.body.active, true);
  assert.match(String(r.body.answer), /lapsed/);
});

test("registry: a retired / inactive entity has active false", async () => {
  const { r } = await replay("registry retired entity");
  assert.equal(r.status, 200);
  assert.equal(r.body.active, false);
  assert.equal(r.body.entity_status, "INACTIVE");
  assert.equal(r.body.lei_status, "RETIRED");
  assert.match(String(r.body.answer), /inactive/);
});

test("registry: unknown company and wrong jurisdiction are refused, never guessed", async () => {
  const u = await replay("registry unknown company");
  assert.equal(u.r.status, 200);
  assert.equal(u.r.body.found, false);
  assert.equal(u.r.body.legal_name, null);
  assert.ok(Array.isArray(u.r.body.searched) && (u.r.body.searched as string[]).length >= 1);
  assert.ok((u.r.body.confidence as number) <= 0.2);
  const j = await replay("registry wrong jurisdiction");
  assert.equal(j.r.status, 200);
  assert.match(String(j.r.body.jurisdiction_note), /asked for DE/); // the record is answered, the mismatch is said plainly
  assert.ok((j.r.body.confidence as number) < 0.9);
});

test("registry: several entities with one legal name answer the active one and name the others", async () => {
  const rec = (lei: string, state: string) => ({
    id: lei,
    attributes: {
      entity: { legalName: { name: "Acme Holdings, Inc." }, status: "ACTIVE", jurisdiction: `US-${state}`, legalAddress: { country: "US", addressLines: ["1 Main St"] }, otherNames: [] },
      registration: { status: "ISSUED" },
    },
  });
  const f = async (url: string) =>
    new Response(JSON.stringify({ data: [rec("AAAAAAAAAAAAAAAAAA01", "DE"), rec("AAAAAAAAAAAAAAAAAA02", "NV")], meta: { pagination: { total: 2, lastPage: 1 } } }), { status: url.includes("lei-records") && !url.includes("-parent") ? 200 : 404 });
  const r = await createApp(ctxFor(f, Date.now()))("/registry", new URLSearchParams({ company: "Acme Holdings Inc", jurisdiction: "US" }));
  assert.equal(r.status, 200);
  assert.equal(r.body.legal_name, "Acme Holdings, Inc.");
  assert.equal((r.body.alternatives as string[]).length, 1);
  assert.match(String(r.body.answer), /Other registrations carry the same name/);
  assert.ok((r.body.confidence as number) < 0.9);
});

test("jurisdiction and name helpers", () => {
  assert.deepEqual(parseJurisdiction("Delaware"), { country: "US", jurisdiction: "US-DE", label: "US-DE" });
  assert.equal(parseJurisdiction("United Kingdom").country, "GB");
  assert.equal(parseJurisdiction("Germany").country, "DE");
  assert.equal(parseJurisdiction("US-CA").jurisdiction, "US-CA");
  assert.throws(() => parseJurisdiction("Atlantis"), /unknown_jurisdiction/);
  assert.equal(coreName("Apple Inc."), "apple");
  assert.equal(normName("Apple Incorporated"), "apple inc");
  assert.equal(coreName("TESCO PLC"), coreName("Tesco Public Limited Company"));
});

// ---- VENDOR_VERIFY_GENERAL ----

test("vendor: the SEC employer id of the registrant makes the vendor valid, with flat scored fields", async () => {
  const { r } = await replay("vendor Apple EIN matches");
  assert.equal(r.status, 200);
  assert.equal(r.body.valid, true);
  assert.equal(r.body.registered_name, "Apple Inc.");
  assert.match(String(r.body.registered_address), /Glendale/);
  assert.equal(r.body.tax_id_checked, true);
  assert.match(String(r.body.tax_id_matched_on), /EIN/);
  assert.equal(r.body.vendor, "Apple Inc.");
  assert.equal(r.body.vat_number, "94-2404110");
  for (const k of ["vendor", "vat_number", "valid", "registered_name", "registered_address"]) assert.notEqual(typeof r.body[k], "object", k);
});

test("vendor: a US employer id that differs from the registrant's is valid false, not a refusal", async () => {
  const { r } = await replay("vendor Apple wrong EIN");
  assert.equal(r.status, 200);
  assert.equal(r.body.valid, false);
  assert.match(String(r.body.invalid_because), /differs/);
  assert.match(String(r.body.answer), /^Not valid/);
});

test("vendor: no tax id checks the registration only; a LEI is accepted as the identifier", async () => {
  const n = await replay("vendor Apple no tax id");
  assert.equal(n.r.body.valid, true);
  assert.equal(n.r.body.tax_id_checked, false);
  const l = await replay("vendor Apple LEI as id");
  assert.equal(l.r.body.valid, true);
  assert.equal(l.r.body.tax_id_matched_on, "LEI");
});

test("vendor: a VAT number VIES holds under another company's name is not valid for this vendor", async () => {
  const { r } = await replay("vendor EU VAT not verifiable");
  assert.equal(r.status, 200);
  assert.equal(r.body.valid, false); // VIES names a different company as the holder of this Irish number
  assert.equal(r.body.tax_id_checked, true);
  assert.match(String(r.body.invalid_because), /APPLE DISTRIBUTION INTERNATIONAL LTD/);
});

test("vendor: a retired GLEIF entity is not valid; ambiguous and unknown vendors are refused", async () => {
  const t = await replay("vendor retired entity");
  assert.equal(t.r.status, 200);
  assert.equal(t.r.body.valid, false);
  assert.equal(t.r.body.entity_status, "INACTIVE");
  const a = await replay("vendor ambiguous Goldman Sachs");
  assert.equal(a.r.status, 200);
  assert.ok((a.r.body.alternatives as string[] | undefined) == null || Array.isArray(a.r.body.alternatives));
  const u = await replay("vendor unknown");
  assert.equal(u.r.status, 200);
  assert.equal(u.r.body.found, false);
  assert.equal(u.r.body.valid, null); // nothing is known about it: not claimed invalid either
  assert.equal(u.r.body.registered_name, null);
  const nv = await replay("vendor not in any register");
  assert.equal(nv.r.body.found, false);
  assert.match(String(nv.r.body.answer), /Could not establish/);
});

// ---- B2B_IDENTITY_ENRICHMENT_GENERAL ----

test("identity: Apple joins SEC, GLEIF and Wikidata fields", async () => {
  const { r } = await replay("identity Apple");
  assert.equal(r.status, 200);
  assert.equal(r.body.company, "Apple Inc.");
  assert.equal(r.body.industry, "Electronic Computers");
  assert.equal(r.body.sic, "3571");
  assert.equal(r.body.cik, 320193);
  assert.equal(r.body.tickers, "AAPL");
  assert.equal(r.body.state_of_incorporation, "CA");
  assert.equal(r.body.lei, "HWUPKR0MPOU8FGXBT394");
  assert.match(String(r.body.headquarters), /CUPERTINO/);
  assert.equal(typeof r.body.employee_count, "number");
  assert.match(String(r.body.employee_count_as_of), /^\d{4}-\d\d-\d\d$/);
  assert.match(String(r.body.employee_count_source), /^Wikidata Q312/);
  assert.equal(r.body.not_available, null);
  assert.match(String(r.body.answer), /Employees: /);
});

test("identity: the newest dated, non-deprecated Wikidata headcount is used and dated", async () => {
  const { r } = await replay("identity headcount NVDA");
  assert.equal(r.status, 200);
  assert.equal(r.body.employee_count, 42000);
  assert.equal(r.body.employee_count_as_of, "2026-01-25");
});

test("identity: no Wikidata item, or an item without P1128, leaves employee_count null with the reason", async () => {
  const n = await replay("identity no Wikidata item");
  assert.equal(n.r.status, 200);
  assert.equal(n.r.body.employee_count, null);
  assert.equal(n.r.body.employee_count_as_of, null);
  assert.match(String(n.r.body.not_available), /employee_count: /);
  assert.equal(n.r.body.industry != null, true);
  const p = await replay("identity Wikidata item without P1128");
  assert.equal(p.r.body.employee_count, null);
  assert.match(String(p.r.body.not_available), /no employee count/);
  assert.match(String(p.r.body.answer), /No headcount is published/);
});

function wikidataApp(rows: unknown[], seen: string[]) {
  const f = async (url: string) => {
    if (!url.startsWith("https://query.wikidata.org/sparql")) return new Response("{}", { status: 404 });
    seen.push(new URL(url).searchParams.get("query")!);
    return new Response(JSON.stringify({ results: { bindings: rows } }), { status: 200 });
  };
  return createWikidata(ctxFor(f, Date.UTC(2026, 11, 17)));
}
const row = (item: string, emp?: number, pit?: string, rank = "Normal") => ({
  item: { value: `http://www.wikidata.org/entity/${item}` },
  ...(emp != null ? { emp: { value: String(emp) } } : {}),
  ...(pit ? { pit: { value: `${pit}T00:00:00Z` } } : {}),
  rank: { value: `http://wikiba.se/ontology#${rank}Rank` },
});

test("wikidata: a company with only a CIK is matched on P5531 alone, never by name", async () => {
  const seen: string[] = [];
  const h = await wikidataApp([row("Q1", 100, "2020-01-01"), row("Q1", 120, "2024-06-30"), row("Q1", 999, "2027-01-01"), row("Q1", 5, "2025-01-01", "Deprecated")], seen)({ cik: 1234 });
  assert.match(seen[0]!, /wdt:P5531 "0000001234"/);
  assert.doesNotMatch(seen[0]!, /P1278/);
  assert.equal(h.employee_count, 120); // newest dated, not future-dated, not deprecated
  assert.equal(h.as_of, "2024-06-30");
});

test("wikidata: LEI and CIK leading to different items, conflicting values, or no identifier give no number", async () => {
  const two = await wikidataApp([row("Q1", 10, "2024-01-01"), row("Q2", 20, "2024-01-01")], [])({ lei: "HWUPKR0MPOU8FGXBT394", cik: 320193 });
  assert.equal(two.employee_count, null);
  assert.match(String(two.why), /different Wikidata items/);
  const clash = await wikidataApp([row("Q1", 10, "2024-01-01"), row("Q1", 20, "2024-01-01")], [])({ cik: 7 });
  assert.equal(clash.employee_count, null);
  assert.match(String(clash.why), /conflicting/);
  const seen: string[] = [];
  const noId = await wikidataApp([], seen)({});
  assert.equal(noId.employee_count, null);
  assert.deepEqual(seen, []);
});

test("identity: a ticker resolves, and the SEC short name still finds its GLEIF record", async () => {
  const { r } = await replay("identity ticker MSFT");
  assert.equal(r.status, 200);
  assert.equal(r.body.cik, 789019);
  assert.equal(r.body.lei, "INR2EJN1ERAN0W5ZP974");
});

test("identity: a non-SEC company is answered from GLEIF alone, and a web domain or unknown name is refused", async () => {
  const g = await replay("identity not an SEC registrant (GLEIF only)");
  assert.equal(g.r.status, 200);
  assert.equal(g.r.body.cik, null);
  assert.equal(g.r.body.industry, null);
  assert.equal(g.r.body.sources, "GLEIF and Wikidata"); // the LEI alone pins the Wikidata item
  assert.equal(typeof g.r.body.employee_count, "number");
  const u = await replay("identity unknown");
  assert.equal(u.r.status, 200);
  assert.equal(u.r.body.found, false);
  assert.equal(u.r.body.employee_count, null);
  assert.equal(u.r.body.industry, null);
  assert.ok((u.r.body.confidence as number) <= 0.2);
  assert.ok((u.r.body.searched as string[]).length >= 2);
});

// ---- the graded B2B_IDENTITY_ENRICHMENT_GENERAL requests ----

test("identity: web domains are answered from the Wikidata official-website property, with a dated headcount", async () => {
  for (const [name, domain, company, minEmp] of [
    ["identity domain nvidia.com", "nvidia.com", /NVIDIA/i, 30000],
    ["identity domain siemens.com", "siemens.com", /Siemens/i, 200000],
    ["identity domain atlascopcogroup.com", "atlascopco.com", /Atlas Copco/i, 30000],
  ] as const) {
    const { r, misses } = await replay(name);
    assert.equal(r.status, 200, name);
    assert.equal(r.body.found, true, name);
    assert.match(String(r.body.company), company, name);
    assert.equal(r.body.domain, domain, name);
    assert.ok((r.body.employee_count as number) >= minEmp, name);
    assert.match(String(r.body.employee_count_as_of), /^\d{4}-\d{2}-\d{2}$/, name);
    assert.equal(typeof r.body.industry, "string", name);
    assert.equal(typeof r.body.headquarters, "string", name);
    assert.deepEqual(misses, [], name);
  }
});

test("identity: a domain no source knows is a plain not-found, never an invented company", async () => {
  const { r } = await replay("identity domain no company at all");
  assert.equal(r.status, 200);
  assert.equal(r.body.found, false);
  assert.equal(r.body.employee_count, null);
  assert.equal(r.body.industry, null);
  assert.equal(r.body.headquarters, null);
  assert.match(String(r.body.answer), /Could not establish/);
  assert.match(String((r.body.searched as string[]).join(" ")), /official website/);
});

test("identity: a private company or subsidiary is found by its exact Wikidata label, with no invented headcount", async () => {
  const { r } = await replay("identity private company Piedmont Airlines");
  assert.equal(r.status, 200);
  assert.equal(r.body.found, true);
  assert.equal(r.body.company, "Piedmont Airlines");
  assert.equal(r.body.employee_count, null);
  assert.equal(r.body.industry, null);
  assert.equal(r.body.domain, "piedmont-airlines.com");
  assert.ok((r.body.alternatives as string[]).some((a) => /Q677831/.test(a))); // the 1948-89 airline of the same name is named, not mixed in
  assert.ok((r.body.confidence as number) < 0.8);
});

test("identity: a jurisdiction in brackets after a fund name is a hint, not part of the name", async () => {
  const { r } = await replay("identity fund with jurisdiction in brackets");
  assert.equal(r.status, 200);
  assert.equal(r.body.found, true);
  assert.equal(r.body.company, "NB Secondary Opportunities Offshore EU Fund VI-Euro SCSp");
  assert.equal(r.body.jurisdiction, "LU");
  assert.equal(r.body.employee_count, null);
  const g = await replay("registry fund with jurisdiction in brackets");
  assert.equal(g.r.status, 200);
  assert.equal(g.r.body.found, true);
  assert.equal(g.r.body.lei, r.body.lei);
});

test("identity: Enel S.p.A. is answered from GLEIF and Wikidata", async () => {
  const { r } = await replay("identity Enel S.p.A.");
  assert.equal(r.status, 200);
  assert.equal(r.body.found, true);
  assert.equal(typeof r.body.employee_count, "number");
});

test("registry: a French company absent from GLEIF is answered from the French national register", async () => {
  const { r, misses } = await replay("registry French company from the national register");
  assert.equal(r.status, 200);
  assert.equal(r.body.found, true);
  assert.equal(r.body.legal_name, "CHAMAND PIERRE PLOMBERIE");
  assert.equal(r.body.registration_id, "479611980");
  assert.equal(r.body.active, false); // ceased
  assert.equal(r.body.jurisdiction, "FR");
  assert.match(String(r.body.registered_address), /POUCHARRAMET/);
  assert.match(String(r.body.answer), /ceased/);
  assert.deepEqual(misses, []);
});

test("filings: a company that is not an SEC registrant gets zero filings and a plain note, not a lookalike's filings", async () => {
  const { r } = await replay("filings NEXT PLC is not an SEC registrant");
  assert.equal(r.status, 200);
  assert.equal(r.body.found, false);
  assert.equal(r.body.filing_count, 0);
  assert.deepEqual(r.body.filings, []);
  assert.match(String(r.body.note), /not in EDGAR.s list of registrants with a ticker, so it probably files with its home regulator/);
  assert.match(String(r.body.answer), /Could not establish SEC filings for "NEXT PLC"/);
});

// ---- legal forms and VAT numbers ----

import { formOf, nameSpellings, sameCompany } from "../src/core.ts";
import { splitVat } from "../src/vies.ts";

test("names: legal-form spellings are equal, different forms and different companies are not", () => {
  for (const [a, b] of [["Siemens AG", "Siemens Aktiengesellschaft"], ["Acme Ltd", "ACME LIMITED"], ["Acme Inc.", "Acme Incorporated"], ["Acme Corp", "Acme Corporation"], ["Foo GmbH", "Foo Gesellschaft mit beschränkter Haftung"], ["Foo SpA", "Foo Società per Azioni"], ["Foo NV", "Foo Naamloze Vennootschap"], ["Foo KK", "Foo Kabushiki Kaisha"], ["Tesco", "TESCO PLC"], ["Tesco Public Limited Company", "Tesco plc"]] as [string, string][]) {
    assert.ok(sameCompany(a, b), `${a} = ${b}`);
  }
  for (const [a, b] of [["Siemens AG", "Siemens Energy AG"], ["Siemens AG", "Siemens plc"], ["Siemens AG", "Siemens SE"], ["Acme Ltd", "Acme Inc"], ["Apple Inc", "Apple Hospitality REIT Inc"]] as [string, string][]) {
    assert.ok(!sameCompany(a, b), `${a} != ${b}`);
  }
  assert.equal(formOf("Siemens Aktiengesellschaft"), "ag");
  assert.ok(nameSpellings("Siemens AG").includes("Siemens Aktiengesellschaft"));
  assert.deepEqual(splitVat("DE 143.454.214"), { country: "DE", number: "143454214" });
  assert.deepEqual(splitVat("143454214"), { country: null, number: "143454214" });
});

test("registry: Siemens AG finds Siemens Aktiengesellschaft, but not Siemens Energy AG's record for Siemens AG", async () => {
  const a = await replay("registry Siemens AG abbreviation of Aktiengesellschaft");
  assert.equal(a.r.status, 200);
  assert.equal(a.r.body.found, true);
  assert.equal(a.r.body.legal_name, "Siemens Aktiengesellschaft");
  assert.equal(a.r.body.active, true);
  assert.deepEqual(a.misses, []);
  const e = await replay("registry Siemens Energy AG is a different company");
  assert.equal(e.r.body.legal_name, "Siemens Energy AG");
  assert.notEqual(e.r.body.lei, a.r.body.lei);
  assert.equal((await replay("registry SAP SE Germany")).r.body.legal_name, "SAP SE");
});

test("registry: a company registered elsewhere than asked is answered with the mismatch said plainly", async () => {
  const { r } = await replay("registry company registered outside the asked jurisdiction (Tesla Delaware)");
  assert.equal(r.body.found, true);
  assert.equal(r.body.legal_name, "TESLA, INC.");
  assert.match(String(r.body.jurisdiction_note), /asked for US-DE but the record is registered in US-TX/);
  assert.ok((r.body.confidence as number) < 0.9);
});

test("registry: a native-script legal name is found through GLEIF other names, and accents or an omitted legal form do not hide a match", async () => {
  const t = (await replay("registry native-script legal name found through other names (Toyota)")).r.body;
  assert.equal(t.found, true);
  assert.equal(t.lei, "5493006W3QUS5LMH6R84");
  const l = (await replay("registry accents and a legal form the register omits (LVMH SE)")).r.body;
  assert.equal(l.found, true);
  assert.match(String(l.legal_name), /^LVMH MOET HENNESSY LOUIS VUITTON/);
});

test("identity: a domain whose only exact Wikidata website hit is a subsidiary resolves to the parent, never the subsidiary", async () => {
  const m = (await replay("identity domain whose first Wikidata hit is a subsidiary (microsoft.com)")).r.body;
  assert.equal(m.found, true);
  assert.match(String(m.company), /MICROSOFT/i);
  assert.notEqual(m.company, "BigPark");
  const t = (await replay("identity domain of a foreign filer (toyota.co.jp)")).r.body;
  assert.match(String(t.company), /TOYOTA/i);
  assert.notEqual(t.company, "WiLL");
});

test("financials: a 20-F filer's ADR is never multiplied by the ordinary share count", async () => {
  const { r } = await replay("financials ADR filer gets no invented market cap (Toyota)");
  assert.equal(r.status, 200);
  assert.equal(r.body.found, false);
  assert.equal(r.body.reason_code, "adr_ratio_unknown");
  assert.equal(r.body.market_cap_usd, null);
});

test("identity: a bare name answers the group parent, a name with its form keeps the right entity, a form in front is understood", async () => {
  const bare = (await replay("identity bare name prefers the group parent (Atlas Copco)")).r.body;
  assert.equal(bare.legal_name, "ATLAS COPCO AKTIEBOLAG");
  assert.ok((bare.alternatives as string[]).some((a) => /ATLAS COPCO LIMITED/.test(a))); // the British subsidiary is named, not chosen
  const ab = (await replay("identity legal form keeps the right entity (Atlas Copco AB)")).r.body;
  assert.equal(ab.legal_name, "ATLAS COPCO AKTIEBOLAG");
  assert.equal(ab.jurisdiction, "SE");
  const v = (await replay("identity form written in front of the name (Volvo)")).r.body;
  assert.match(String(v.legal_name), /^Aktiebolaget Volvo/i);
  assert.ok(v.headquarters);
  for (const n of ["identity Nordic legal forms (Novo Nordisk A/S)", "identity Nordic legal forms (Nokia Oyj)"]) assert.equal((await replay(n)).r.body.found, true);
});

test("identity: Shopify's SEC code Z4 is shown as Canada", async () => {
  const b = (await replay("identity SEC place code shown as a place (Shopify)")).r.body;
  assert.equal(b.state_of_incorporation, "Canada");
  assert.doesNotMatch(String(b.answer), /Z4/);
});

import { secPlace } from "../src/identity.ts";
test("names: Nordic and other European legal forms are equal across spellings and positions, and never across different forms", () => {
  for (const [a, b] of [["Atlas Copco AB", "Atlas Copco Aktiebolag"], ["Aktiebolaget Volvo", "Volvo AB"], ["Volvo AB (publ)", "Volvo AB"], ["Nokia Oyj", "NOKIA OYJ"], ["Equinor ASA", "EQUINOR ASA"], ["Novo Nordisk A/S", "Novo Nordisk AS"], ["Foo SAS", "FOO S.A.S."], ["Foo KGaA", "Foo KGAA"], ["Foo SpA", "Foo S.p.A."], ["Foo SL", "FOO S.L."], ["Atlas Copco", "Atlas Copco AB"]] as [string, string][]) {
    assert.ok(sameCompany(a, b), `${a} = ${b}`);
  }
  for (const [a, b] of [["Atlas Copco AB", "Atlas Copco Limited"], ["Volvo AB", "Volvo Cars AB"], ["Nokia Oyj", "Nokia Corp"], ["Equinor ASA", "Equinor AS"]] as [string, string][]) {
    assert.ok(!sameCompany(a, b), `${a} != ${b}`);
  }
});

test("identity: SEC place codes are shown as places, and unknown codes are left out rather than shown raw", () => {
  assert.equal(secPlace("Z4"), "Canada");
  assert.equal(secPlace("DE"), "DE");
  assert.equal(secPlace("ZZ"), null);
  assert.equal(secPlace(null), null);
});

test("identity: when GLEIF cannot be reached the answer comes from the other sources and says so; 502 only if nothing else answers", async () => {
  const s = recorded.find((x) => x.name === "identity Apple")!;
  const noGleif = Object.fromEntries(Object.entries(s.entries).filter(([k]) => !k.includes("gleif.org")));
  const { fetch } = replayFetch(noGleif);
  const r = await createApp(ctxFor(fetch, s.now))("/identity", new URLSearchParams(s.query));
  assert.equal(r.status, 200);
  assert.equal(r.body.cik, 320193);
  assert.equal(r.body.lei ?? null, null);
  assert.match(String((r.body.notes as string[]).join(" ")), /GLEIF was not reached/);
  const none = replayFetch({});
  const dead = await createApp(ctxFor(none.fetch, s.now))("/identity", new URLSearchParams({ company: "Atlas Copco" }));
  assert.equal(dead.status, 502);
});

test("registry: GLEIF is retried once after a failure", async () => {
  const s = recorded.find((x) => x.name === "registry Apple Inc US")!;
  const { fetch: base } = replayFetch(s.entries);
  let failed = 0;
  const f = async (url: string, init?: RequestInit) => {
    if (failed < 1 && url.includes("gleif.org")) {
      failed++;
      throw new TypeError("network");
    }
    return base(url, init);
  };
  const r = await createApp(ctxFor(f as never, s.now))("/registry", new URLSearchParams(s.query));
  assert.equal(failed, 1);
  assert.equal(r.status, 200);
  assert.equal(r.body.found, true);
});

import { brandOf, plausible } from "../src/identity.ts";
test("identity: brand and plausibility helpers", () => {
  assert.equal(brandOf("www.toyota.co.jp"), "toyota");
  assert.equal(brandOf("atlascopcogroup.com"), "atlascopcogroup");
  assert.ok(plausible("Stripe", "stripe") && plausible("Atlas Copco", "atlascopcogroup") && plausible("Toyota Motor Corporation", "toyota"));
  assert.ok(!plausible("BigPark", "microsoft") && !plausible("WiLL", "toyota"));
});

test("vendor: a German VAT number is checked in VIES; active is valid, inactive is not valid", async () => {
  const ok = (await replay("vendor SAP SE with a valid German VAT number")).r;
  assert.equal(ok.body.valid, true);
  assert.equal(ok.body.tax_id_matched_on, "EU VIES VAT register");
  assert.match(String(ok.body.answer), /^Valid: .*VIES/);
  const bad = (await replay("vendor SAP SE with an inactive German VAT number")).r;
  assert.equal(bad.body.valid, false);
  assert.equal(bad.body.tax_id_checked, true);
  assert.match(String(bad.body.answer), /^Not valid/);
  const s = (await replay("vendor Siemens AG with a valid German VAT number")).r;
  assert.equal(s.body.valid, true);
});

test("vendor: a tax id that cannot be checked leaves valid unknown, and the answer never says not valid", async () => {
  for (const name of ["vendor SAP SE with a UK VAT number cannot be checked"]) {
    const { r } = await replay(name);
    assert.equal(r.status, 200, name);
    assert.equal(r.body.valid, null, name);
    assert.equal(r.body.tax_id_checked, false, name);
    assert.ok(r.body.registered_name, name);
    assert.match(String(r.body.answer), /^Undetermined, not invalid/, name);
    assert.doesNotMatch(String(r.body.answer), /^Not valid/, name);
  }
});

test("vendor: when VIES is down the result is unknown, not invalid", async () => {
  const s = recorded.find((x) => x.name === "vendor SAP SE with a valid German VAT number")!;
  const entries = Object.fromEntries(Object.entries(s.entries).filter(([k]) => !k.includes("ec.europa.eu")));
  const { fetch } = replayFetch(entries);
  const r = await createApp(ctxFor(fetch, s.now))("/vendor-verify", new URLSearchParams(s.query));
  assert.equal(r.status, 200);
  assert.equal(r.body.valid, null);
  assert.match(String(r.body.tax_id_unchecked_because), /VIES/);
});

// ---- FINANCIAL_DATA_GENERAL: tokens, markets and "Name (TICKER)" ----

test("financials: the validator's four asset kinds all answer with a market_cap_usd", async () => {
  for (const [name, type] of [["financials market Qatar", "market"], ["financials market Japan", "market"], ["financials token Render Token (RENDER)", "crypto"], ["financials company Apple Inc. (AAPL)", "us_listed_company"]] as const) {
    const { r } = await replay(name);
    assert.equal(r.status, 200, name);
    assert.equal(r.body.asset_type, type, name);
    assert.ok((r.body.market_cap_usd as number) > 1e8, name);
    assert.equal(typeof r.body.metrics, "string", name);
  }
});

test("financials: a country is a market, never an ambiguous company search", async () => {
  const j = (await replay("financials market Japan")).r.body;
  assert.equal(j.asset, "Japan");
  assert.equal(j.as_of, "2025");
  assert.equal(j.data_year, 2025);
  assert.equal(j.volume_24h_usd, Math.round((j.annual_value_traded_usd as number) / 252));
  assert.equal(j.volume_is_estimate, true);
  assert.match(String(j.metrics), /^market cap \$[\d,]+ \(end of 2025/);
  assert.match(String(j.metrics), /average daily traded value .*2025 total of/);
  assert.match(String(j.answer), /^Japan's stock market has a total market capitalisation of about \$\d+\.\d\d trillion.*end of 2025/);
  assert.ok((j.market_cap_usd as number) > 5e12 && (j.market_cap_usd as number) < 1e13);
  assert.equal(j.error, undefined);
  const q = (await replay("financials market Qatar")).r.body;
  assert.ok((q.market_cap_usd as number) > 1e11 && (q.market_cap_usd as number) < 3e11);
});

test("financials: market phrasings, the world and a country with no figure", async () => {
  const us = await replay("financials market phrase US stock market");
  assert.equal(us.r.body.asset, "United States");
  const w = await replay("financials market world");
  assert.equal(w.r.body.asset, "World");
  assert.ok((w.r.body.market_cap_usd as number) > (us.r.body.market_cap_usd as number));
  const n = await replay("financials market no figure");
  assert.equal(n.r.status, 200);
  assert.equal(n.r.body.found, false);
  assert.equal(n.r.body.reason_code, "no_market_data");
});

test("financials: market confidence falls with the age of the World Bank year", () => {
  const conf = (age: number) => explain("/financials", { asset_type: "market", asset: "X", market_cap_usd: 1e9, data_year: 2026 - age, data_age_years: age }).confidence;
  assert.ok(conf(1) > conf(2) && conf(2) > conf(3) && conf(3) > conf(6));
  assert.equal(marketKey("Japan"), "JP");
  assert.equal(marketKey("market cap of Germany"), "DE");
  assert.equal(marketKey("Apple Inc."), null);
  assert.equal(marketKey("AAPL"), null);
});

test("financials: a bracketed symbol finds a token beyond the fixed table and fills volume and a cross-check", async () => {
  const { r } = await replay("financials token Render Token (RENDER)");
  assert.equal(r.body.asset, "Render (RENDER)");
  assert.equal(typeof r.body.volume_24h_usd, "number");
  assert.ok((r.body.volume_24h_usd as number) > 0);
  assert.ok(r.body.cross_check_difference_pct != null);
  const t = await replay("financials token Bittensor (TAO)");
  assert.equal(t.r.status, 200);
  assert.equal(t.r.body.asset_type, "crypto");
  const a = await replay("financials token by name Aave");
  assert.equal(a.r.body.asset, "Aave (AAVE)");
  const l = await replay("financials table token Chainlink (LINK)");
  assert.equal(l.r.body.asset, "Chainlink (LINK)");
});

test("financials: Name (TICKER) prefers the bracketed ticker for companies, and nothing-matches is refused", async () => {
  const a = (await replay("financials company Apple Inc. (AAPL)")).r.body;
  assert.equal(a.ticker, "AAPL");
  const m = (await replay("financials company Microsoft (MSFT)")).r.body;
  assert.equal(m.ticker, "MSFT");
  assert.equal(m.asset_type, "us_listed_company");
  const z = await replay("financials nothing matches");
  assert.equal(z.r.status, 200);
  assert.equal(z.r.body.reason_code, "name_ticker_mismatch");
  assert.equal(z.r.body.market_cap_usd, null);
});

test("financials: splitAsset parses brackets, including two symbols", () => {
  assert.deepEqual(splitAsset("Render Token (RENDER)"), { name: "Render Token", symbols: ["RENDER"] });
  assert.deepEqual(splitAsset("Apple Inc. ($aapl)"), { name: "Apple Inc.", symbols: ["AAPL"] });
  assert.deepEqual(splitAsset("Polygon (MATIC/POL)"), { name: "Polygon", symbols: ["MATIC", "POL"] });
  assert.deepEqual(splitAsset("Japan"), { name: "Japan", symbols: [] });
});

test("financials: VeChain (VET) is the token, never Vermilion Energy, which answers only to its own name", async () => {
  const v = (await replay("financials token VeChain (VET)")).r.body;
  assert.equal(v.asset, "VeChain (VET)");
  assert.equal(v.asset_type, "crypto");
  assert.equal(v.cik, undefined);
  const e = (await replay("financials company Vermilion Energy (VET)")).r.body;
  assert.equal(e.ticker, "VET");
  assert.equal(e.asset_type, "us_listed_company");
  const m = await replay("financials mismatch Banana Republic (VET)");
  assert.equal(m.r.status, 200);
  assert.equal(m.r.body.reason_code, "name_ticker_mismatch");
  assert.equal(m.r.body.market_cap_usd, null);
});

test("financials: named tokens resolve, including renamed ones, with their own asset names", async () => {
  const want: [string, string][] = [
    ["financials token Ripple (XRP)", "Ripple (XRP)"],
    ["financials token Render Token (RENDER)", "Render (RENDER)"],
    ["financials table token Chainlink (LINK)", "Chainlink (LINK)"],
    ["financials token Polygon (MATIC/POL)", "Polygon (POL)"],
    ["financials table Polygon (MATIC)", "Polygon (POL)"],
    ["financials token Toncoin (TON)", "Toncoin (TON)"],
    ["financials token Uniswap (UNI)", "Uniswap (UNI)"],
  ];
  for (const [name, asset] of want) {
    const { r } = await replay(name);
    assert.equal(r.status, 200, name);
    assert.equal(r.body.asset, asset, name);
    assert.ok((r.body.market_cap_usd as number) > 1e8, name);
  }
  assert.equal((await replay("financials company Apple Inc. (AAPL)")).r.body.ticker, "AAPL");
  assert.equal((await replay("financials company Google (GOOGL)")).r.body.company, "Alphabet Inc.");
});

test("financials: name resemblance and crypto signals", () => {
  assert.ok(resembles("Apple", ["Apple Inc."], "AAPL"));
  assert.ok(resembles("IBM", ["INTERNATIONAL BUSINESS MACHINES CORP"], "IBM"));
  assert.ok(resembles("JP Morgan", ["JPMORGAN CHASE & CO"], "JPM"));
  assert.ok(!resembles("VeChain", ["VERMILION ENERGY INC."], "VET"));
  for (const n of ["Render Token", "VeChain", "Toncoin", "Render Network"]) assert.ok(cryptoSignal(n), n);
  for (const n of ["Apple Inc.", "Palo Alto Networks", "Vermilion Energy"]) assert.ok(!cryptoSignal(n), n);
});

// a token outside the large-asset table whose symbol is also a listed ticker, served from synthetic sources
function sharedSymbol() {
  const f = async (url: string) => {
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.endsWith("company_tickers.json")) return json({ 0: { cik_str: 1, ticker: "WDG", title: "Wedge Drilling Inc" } });
    if (url.includes("submissions/CIK")) return json({ name: "Wedge Drilling Inc", formerNames: [] });
    if (url.includes("/search?query=WDG")) return json({ coins: [{ id: "widgetchain", name: "Widgetchain", symbol: "WDG", market_cap_rank: 200 }] });
    if (url.includes("/coins/markets")) return json([{ name: "Widgetchain", market_cap: 5e8, total_volume: 1e6, current_price: 1, circulating_supply: 5e8, last_updated: "2026-12-18T00:00:00.000Z" }]);
    return json({}, 404);
  };
  return createApp(ctxFor(f, Date.UTC(2026, 11, 18)));
}

test("financials: a token sharing a listed ticker is chosen by its name, in the generic path too", async () => {
  const r = await sharedSymbol()("/financials", new URLSearchParams({ asset: "Widgetchain (WDG)" }));
  assert.equal(r.status, 200);
  assert.equal(r.body.asset, "Widgetchain (WDG)");
  assert.equal(r.body.market_cap_usd, 5e8);
  const bad = await sharedSymbol()("/financials", new URLSearchParams({ asset: "Something Else (WDG)" }));
  assert.equal(bad.body.reason_code, "name_ticker_mismatch");
  assert.equal(bad.body.market_cap_usd, null);
});

// ---- plumbing ----

test("unknown route, oversized parameter and missing input are handled", async () => {
  const app = createApp(ctxFor(replayFetch({}).fetch, Date.now()));
  assert.equal((await app("/nope", new URLSearchParams())).status, 404);
  assert.equal((await app("/financials", new URLSearchParams({ asset: "x".repeat(300) }))).status, 400);
  assert.equal((await app("/financials", new URLSearchParams())).body.error, "missing_asset");
  assert.equal((await app("/registry", new URLSearchParams())).body.error, "missing_company");
  assert.equal((await app("/vendor-verify", new URLSearchParams({ vat_number: "1" }))).body.error, "missing_vendor");
  assert.equal((await app("/identity", new URLSearchParams())).body.error, "missing_company");
});

test("filings.yaml: intents, endpoints and mapped output paths match what the service returns", async () => {
  const y = parse(readFileSync(new URL("../filings.yaml", import.meta.url), "utf8"));
  assert.deepEqual(y.semantics.signal_mapping, { label_field: "answer", confidence_field: "confidence", reason_field: "reason" });
  assert.deepEqual(Object.keys(y.intent_mapping).sort(), [...y.semantics.supported_intents].sort());
  const sample: Record<string, string> = {
    FINANCIAL_DATA_GENERAL: "financials AAPL",
    REGULATORY_FILING_MONITOR_GENERAL: "filings Apple 10-K 12 months",
    CORPORATE_REGISTRY_LOOKUP_GENERAL: "registry Apple Inc US",
    VENDOR_VERIFY_GENERAL: "vendor Apple EIN matches",
    B2B_IDENTITY_ENRICHMENT_GENERAL: "identity Apple",
  };
  for (const [intent, m] of Object.entries<any>(y.intent_mapping)) {
    const ep = y.endpoints.find((e: any) => e.path === m.endpoint);
    assert.ok(ep, intent);
    const { r } = await replay(sample[intent]!);
    for (const [field, spec] of Object.entries<any>(m.output)) assert.ok(spec.path in r.body, `${intent}.${field} -> ${spec.path}`);
    const declared = [...(ep.params.query.required ?? []), ...(ep.params.query.optional ?? [])].map((p: any) => p.name);
    for (const [param, spec] of Object.entries<any>(m.input)) {
      assert.ok(declared.includes(param), `${intent} input ${param}`);
      assert.ok(spec.from in y.input_schema.properties, `${intent} reads ${spec.from}`);
    }
  }
});

test("period parser reads the wordings real questions use", () => {
  const now = Date.UTC(2026, 11, 17, 9, 0);
  const at = (q: string) => { const p = parsePeriod(q, now); return [p.start, p.end]; };
  const cases: [string, string, string][] = [
    ["1 January to 31 March 2025", "2025-01-01", "2025-03-31"],
    ["fiscal year ended 1 February 2025", "2024-02-02", "2025-02-01"],
    ["November to February 2025", "2024-11-01", "2025-02-28"],
    ["May 1-15, 2025", "2025-05-01", "2025-05-15"],
    ["H1 2025", "2025-01-01", "2025-06-30"],
    ["3Q25", "2025-07-01", "2025-09-30"],
    ["quarter ended June 30, 2025", "2025-04-01", "2025-06-30"],
    ["01/31/2025", "2025-01-31", "2025-01-31"],
    ["year to date", "2026-01-01", "2026-12-17"],
    ["2023-2024", "2023-01-01", "2024-12-31"],
    ["filings made between 2025-07-01 and 2025-09-30", "2025-07-01", "2025-09-30"],
    ["the week of 5 May 2025", "2025-05-05", "2025-05-11"],
  ];
  for (const [q, a, b] of cases) assert.deepEqual(at(q), [a, b], q);
  const q = parsePeriod("latest 10-Q", now);
  assert.equal(q.latest, true);
  assert.equal(q.form, "10-Q");
  assert.equal(parsePeriod("last 5 10-Qs", now).take, 5);
  for (const bad of ["whenever the moon", "30 February 2025", "2025-13-01"]) assert.throws(() => parsePeriod(bad, now), /unknown_period/, bad);
});

test("filings: a question naming ticker, name and CIK together finds the company, and a fiscal year finds the report filed after it", async () => {
  const files: Record<string, unknown> = {
    "https://www.sec.gov/files/company_tickers.json": { 0: { cik_str: 77, ticker: "QQX", title: "QUIXOTE CORP/DE" }, 1: { cik_str: 78, ticker: "OTH", title: "Other Co" } },
    "https://data.sec.gov/submissions/CIK0000000077.json": {
      cik: "77", name: "QUIXOTE CORP/DE", tickers: ["QQX"],
      filings: { files: [], recent: {
        accessionNumber: ["a-4", "a-3", "a-2", "a-1"], form: ["10-Q", "10-K", "8-K", "10-K"],
        filingDate: ["2025-06-05", "2025-03-25", "2025-01-10", "2024-03-26"], reportDate: ["2025-05-03", "2025-02-01", "2025-01-09", "2024-02-03"],
        primaryDocument: ["d", "c", "b", "a"], primaryDocDescription: ["", "", "", ""] } },
    },
  };
  const app = createApp(ctxFor(async (url) => (files[String(url)] ? new Response(JSON.stringify(files[String(url)])) : new Response("{}", { status: 404 })), Date.UTC(2026, 11, 24)));
  const ask = async (entity: string, period: string) => (await app("/filings", new URLSearchParams({ entity, period }))).body;
  for (const who of ["QQX (QUIXOTE CORP, CIK 0000000077)", "Quixote Corp", "Quixote Corp (NASDAQ: QQX)", "Quixote (QQX)", "QUIXOTE CORP/DE"]) {
    const b = await ask(who, "latest 10-Q");
    assert.equal(b.cik, 77, who);
    assert.equal(b.latest_accession, "a-4", who);
    assert.equal(b.filing_count, 1, who);
  }
  const k = await ask("Quixote 10-K", "fiscal year ended 1 February 2025");
  assert.equal(k.filing_count, 1);
  assert.equal(k.latest_accession, "a-3");
  const all = await ask("Quixote Corp", "fiscal year ended 1 February 2025");
  assert.equal(all.filing_count, 2);
  assert.match(String(all.answer), /The report covering that period: 10-K .*a-3/);
});
