import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { createApp } from "../src/app.ts";
import { coreName, normName } from "../src/core.ts";
import { normForm, splitEntity } from "../src/filings.ts";
import { parsePeriod } from "../src/period.ts";
import { parseJurisdiction } from "../src/registry.ts";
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
  assert.equal(r.status, 422);
  assert.equal(r.body.error, "no_current_shares_outstanding");
});

test("financials: ambiguous company name is refused with the candidates (Goldman Sachs)", async () => {
  const { r } = await replay("financials ambiguous Goldman Sachs");
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "ambiguous_company");
  assert.ok((r.body.candidates as string[]).length >= 3);
  assert.ok((r.body.candidates as string[]).some((c) => c.includes("GOLDMAN SACHS GROUP")));
  assert.equal(r.body.market_cap_usd, undefined);
});

test("financials: unknown ticker and unknown company are refused", async () => {
  const t = await replay("financials unknown ticker");
  assert.equal(t.r.status, 404);
  assert.equal(t.r.body.error, "unknown_ticker");
  const c = await replay("financials unknown company");
  assert.equal(c.r.status, 404);
  assert.equal(c.r.body.error, "unknown_company");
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
  assert.equal(t.r.status, 404);
  assert.equal(t.r.body.error, "unknown_ticker");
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
  assert.equal(u.r.status, 404);
  assert.equal(u.r.body.error, "company_not_found");
  const j = await replay("registry wrong jurisdiction");
  assert.equal(j.r.status, 409);
  assert.equal(j.r.body.error, "jurisdiction_mismatch");
});

test("registry: several entities with one legal name are listed, not guessed", async () => {
  const rec = (lei: string, state: string) => ({
    id: lei,
    attributes: {
      entity: { legalName: { name: "Acme Holdings, Inc." }, status: "ACTIVE", jurisdiction: `US-${state}`, legalAddress: { country: "US", addressLines: ["1 Main St"] }, otherNames: [] },
      registration: { status: "ISSUED" },
    },
  });
  const f = async (url: string) =>
    new Response(JSON.stringify({ data: [rec("AAAAAAAAAAAAAAAAAA01", "DE"), rec("AAAAAAAAAAAAAAAAAA02", "NV")], meta: { pagination: { total: 2, lastPage: 1 } } }), { status: url.includes("lei-records") ? 200 : 404 });
  const r = await createApp(ctxFor(f, Date.now()))("/registry", new URLSearchParams({ company: "Acme Holdings Inc", jurisdiction: "US" }));
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "ambiguous_company");
  assert.equal(r.body.candidate_count, 2);
  assert.equal(r.body.legal_name, undefined);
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

// ---- plumbing ----

test("unknown route, oversized parameter and missing input are handled", async () => {
  const app = createApp(ctxFor(replayFetch({}).fetch, Date.now()));
  assert.equal((await app("/nope", new URLSearchParams())).status, 404);
  assert.equal((await app("/financials", new URLSearchParams({ asset: "x".repeat(300) }))).status, 400);
  assert.equal((await app("/financials", new URLSearchParams())).body.error, "missing_asset");
  assert.equal((await app("/registry", new URLSearchParams())).body.error, "missing_company");
});

test("filings.yaml: intents, endpoints and mapped output paths match what the service returns", async () => {
  const y = parse(readFileSync(new URL("../filings.yaml", import.meta.url), "utf8"));
  assert.deepEqual(y.semantics.signal_mapping, { label_field: "answer", confidence_field: "confidence", reason_field: "reason" });
  assert.deepEqual(Object.keys(y.intent_mapping).sort(), [...y.semantics.supported_intents].sort());
  const sample: Record<string, string> = {
    FINANCIAL_DATA_GENERAL: "financials AAPL",
    REGULATORY_FILING_MONITOR_GENERAL: "filings Apple 10-K 12 months",
    CORPORATE_REGISTRY_LOOKUP_GENERAL: "registry Apple Inc US",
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
