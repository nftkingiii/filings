import { HttpError, type Ctx, type Reply } from "./core.ts";
import { createEdgar } from "./edgar.ts";
import { explain, explainNotFound } from "./explain.ts";
import { createFilings } from "./filings.ts";
import { createFinancials } from "./financials.ts";
import { createIdentity } from "./identity.ts";
import { createRegistry } from "./registry.ts";
import { createWikidata, createWikidataCompany } from "./wikidata.ts";
import { createEnrich, createVendor } from "./vendor.ts";
import { createVies } from "./vies.ts";

export const defaultCtx = (): Ctx => ({
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs: 12_000,
});

const SOFT_FINANCIALS = new Set([
  "unknown_company", "unknown_ticker", "name_ticker_mismatch", "no_market_data", "no_xbrl_financials", "no_current_shares_outstanding",
  "not_listed", "adr_ratio_unknown", "price_unavailable", "stale_price", "share_classes_priced_differently", "ambiguous_company",
]);
const RETRY = new Set(["source_unreachable", "sec_unavailable", "gleif_unavailable"]);

export function createApp(ctx: Ctx = defaultCtx()) {
  const edgar = createEdgar(ctx);
  const financials = createFinancials(ctx, edgar);
  const registry = createRegistry(ctx);
  const filings = createFilings(ctx, edgar, registry);
  const wikidata = createWikidataCompany(ctx);
  const profile = createIdentity(ctx, edgar, registry, wikidata);
  const vendor = createVendor(profile, createVies(ctx), ctx.now);
  const enrich = createEnrich(profile, createWikidata(ctx), wikidata, ctx.now);
  const p = (q: URLSearchParams, k: string): string => q.get(k) ?? "";

  const routes: Record<string, (q: URLSearchParams) => Promise<Record<string, unknown>>> = {
    // FINANCIAL_DATA_GENERAL
    "/financials": (q) => financials(p(q, "asset") || p(q, "company") || p(q, "ticker")),
    // REGULATORY_FILING_MONITOR_GENERAL
    "/filings": (q) => filings(p(q, "entity") || p(q, "company"), p(q, "period"), p(q, "form")),
    // CORPORATE_REGISTRY_LOOKUP_GENERAL
    "/registry": (q) => registry(p(q, "company") || p(q, "entity"), p(q, "jurisdiction")),
    // VENDOR_VERIFY_GENERAL
    "/vendor-verify": (q) => vendor(p(q, "vendor") || p(q, "company"), p(q, "vat_number") || p(q, "tax_id")),
    // B2B_IDENTITY_ENRICHMENT_GENERAL
    "/identity": (q) => enrich(p(q, "company") || p(q, "entity")),
  };

  return async function handle(path: string, query: URLSearchParams): Promise<Reply> {
    const route = routes[path];
    if (!route) return { status: 404, body: { error: "not_found" } };
    for (const v of query.values()) {
      if (v.length > 256) return { status: 400, body: { error: "param_too_long", max: 256 } };
    }
    try {
      // public APIs drop out briefly; one retry before refusing
      const body = await route(query).catch(async (e) => {
        if (!(e instanceof HttpError) || !RETRY.has(e.code)) throw e;
        await ctx.sleep(800);
        return route(query);
      });
      return { status: 200, body: { ...body, ...(body.found === false ? explainNotFound(path, body) : explain(path, body)) } };
    } catch (e) {
      if (e instanceof HttpError && path === "/financials" && SOFT_FINANCIALS.has(e.code)) {
        // a well-formed question gets a plain "could not establish it", never a bare refusal
        return {
          status: 200,
          body: {
            found: false,
            asset: query.get("asset") ?? query.get("company") ?? query.get("ticker") ?? "",
            market_cap_usd: null,
            volume_24h_usd: null,
            metrics: null,
            reason_code: e.code,
            ...e.extra,
            as_of: new Date(ctx.now()).toISOString().slice(0, 10),
            ...explainNotFound(path, { asset: query.get("asset") ?? query.get("company") ?? query.get("ticker") ?? "", reason_code: e.code, ...e.extra }),
          },
        };
      }
      if (e instanceof HttpError) return { status: e.status, body: { error: e.code, ...e.extra } };
      if (process.env.FILINGS_DEBUG) console.error(e);
      return { status: 502, body: { error: "upstream_failure" } };
    }
  };
}
