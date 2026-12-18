import { fetchJson, HttpError, normName, TtlCache, type Ctx } from "./core.ts";
import { countryCodeOf } from "./registry.ts";

const URL_ALL = "https://api.worldbank.org/v2/country/all/indicator/CM.MKT.LCAP.CD?format=json&mrnev=1&per_page=400";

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

  async function load(): Promise<Row[]> {
    const hit = cache.get("all");
    if (hit) return hit;
    const { status, json } = await fetchJson(ctx, URL_ALL, { headers: { accept: "application/json" } });
    const data = Array.isArray(json) ? json[1] : null;
    if (status !== 200 || !Array.isArray(data)) throw new HttpError(502, "worldbank_unavailable", { upstream_status: status });
    const rows: Row[] = data
      .filter((r: any) => typeof r.value === "number" && r.value > 0 && /^\d{4}$/.test(r.date))
      .map((r: any) => ({ iso2: String(r.country.id), name: String(r.country.value), year: Number(r.date), value: r.value }));
    cache.set("all", rows);
    return rows;
  }

  return async function market(input: string): Promise<Record<string, unknown> | null> {
    const key = marketKey(input);
    if (!key) return null;
    const rows = await load();
    const row = rows.find((r) => r.iso2 === key) ?? rows.find((r) => normName(r.name) === normName(key));
    if (!row) {
      throw new HttpError(404, "no_market_data", {
        asset: input,
        note: "The World Bank series of listed-company market capitalisation has no figure for this country (no domestic exchange, or it is not reported).",
      });
    }
    const age = new Date(ctx.now()).getUTCFullYear() - row.year;
    return {
      asset: row.name,
      asset_type: "market",
      query: input,
      market_cap_usd: Math.round(row.value),
      volume_24h_usd: null,
      data_year: row.year,
      data_age_years: age,
      metrics: `total market capitalisation of listed domestic companies, ${row.year}, current US dollars (World Bank indicator CM.MKT.LCAP.CD)`,
      source: "World Bank CM.MKT.LCAP.CD",
      source_url: `https://data.worldbank.org/indicator/CM.MKT.LCAP.CD?locations=${row.iso2}`,
      as_of: String(row.year),
    };
  };
}
