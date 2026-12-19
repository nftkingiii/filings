import { fetchJson, HttpError, normName, TtlCache, type Ctx } from "./core.ts";
import { countryCodeOf } from "./registry.ts";

const bulk = (indicator: string) => `https://api.worldbank.org/v2/country/all/indicator/${indicator}?format=json&mrnev=1&per_page=400`;
const URL_ALL = bulk("CM.MKT.LCAP.CD");
const URL_TRADED = bulk("CM.MKT.TRAD.CD");
const TRADING_DAYS = 252;

interface Row {
  iso2: string;
  name: string;
  year: number;
  value: number;
}

const WRAPPERS = [
  /^(the )?(total )?(stock |equity |share )?market (cap|capitali[sz]ation) (of|for|in) (the )?/,
  /^(the )?(total )?(stock|equity|share) market (of|in) (the )?/,
  / (total )?(stock|equity|share)s? market( cap(itali[sz]ation)?)?$/,
  / market cap(itali[sz]ation)?$/,
  / (stock|equity) market$/,
  / market$/,
];
const WORLD = new Set(["world", "global", "the world", "worldwide", "global equity", "global equities", "global stock"]);

/** "Japan", "market cap of Japan", "US stock market" -> a lookup key (ISO2, or the aggregate's name) or null. */
export function marketKey(raw: string): string | null {
  let s = normName(raw);
  for (let i = 0; i < 2; i++) for (const w of WRAPPERS) s = s.replace(w, "").trim();
  if (!s) return null;
  if (WORLD.has(s)) return "1W";
  if (s === "us" || s === "u s") return "US";
  const code = countryCodeOf(s);
  if (code) return code;
  if (s === "eurozone" || s === "euro area") return "EMU";
  if (s === "european union" || s === "eu") return "EU";
  return null;
}

/**
 * Total market capitalisation of listed domestic companies by country (World Bank CM.MKT.LCAP.CD, most recent
 * non-empty year per country, itself sourced from the World Federation of Exchanges / S&P). A country with no figure
 * is refused, never filled from a neighbour or an older guess.
 */
export function createMarkets(ctx: Ctx) {
  const cache = new TtlCache<Row[]>(12 * 3600_000, ctx.now, 2);

  async function load(url: string): Promise<Row[]> {
    const hit = cache.get(url);
    if (hit) return hit;
    const { status, json } = await fetchJson(ctx, url, { headers: { accept: "application/json" } });
    const data = Array.isArray(json) ? json[1] : null;
    if (status !== 200 || !Array.isArray(data)) throw new HttpError(502, "worldbank_unavailable", { upstream_status: status });
    const rows: Row[] = data
      .filter((r: any) => typeof r.value === "number" && r.value > 0 && /^\d{4}$/.test(r.date))
      .map((r: any) => ({ iso2: String(r.country.id), name: String(r.country.value), year: Number(r.date), value: r.value }));
    cache.set(url, rows);
    return rows;
  }

  return async function market(input: string): Promise<Record<string, unknown> | null> {
    const key = marketKey(input);
    if (!key) return null;
    const rows = await load(URL_ALL);
    const row = rows.find((r) => r.iso2 === key) ?? rows.find((r) => normName(r.name) === normName(key));
    if (!row) {
      throw new HttpError(404, "no_market_data", {
        asset: input,
        note: "The World Bank series of listed-company market capitalisation has no figure for this country (no domestic exchange, or it is not reported).",
      });
    }
    // annual value traded is only an extra: without it the volume stays null
    const traded = (await load(URL_TRADED).catch(() => [] as Row[])).find((r) => r.iso2 === row.iso2) ?? null;
    const daily = traded ? Math.round(traded.value / TRADING_DAYS) : null;
    const mcap = Math.round(row.value);
    const age = new Date(ctx.now()).getUTCFullYear() - row.year;
    return {
      asset: row.name,
      asset_type: "market",
      query: input,
      market_cap_usd: mcap,
      volume_24h_usd: daily,
      volume_is_estimate: daily != null,
      annual_value_traded_usd: traded ? Math.round(traded.value) : null,
      annual_value_traded_year: traded?.year ?? null,
      data_year: row.year,
      data_age_years: age,
      metrics: [
        `market cap $${mcap.toLocaleString("en-US")} (end of ${row.year}, listed domestic companies, current US dollars, World Bank CM.MKT.LCAP.CD)`,
        traded
          ? `estimated daily traded value $${daily!.toLocaleString("en-US")} (estimate: ${traded.year} annual stocks traded $${Math.round(traded.value).toLocaleString("en-US")} divided by ${TRADING_DAYS} trading days, World Bank CM.MKT.TRAD.CD)`
          : "daily traded value not available",
      ].join("; "),
      source: "World Bank CM.MKT.LCAP.CD",
      source_url: `https://data.worldbank.org/indicator/CM.MKT.LCAP.CD?locations=${row.iso2}`,
      as_of: String(row.year),
    };
  };
}
