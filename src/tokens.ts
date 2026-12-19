import { coreName, fetchJson, normName, type Ctx } from "./core.ts";
import type { Coin } from "./financials.ts";

const GECKO = "https://api.coingecko.com/api/v3";
const PAPRIKA = "https://api.coinpaprika.com/v1";

/** "Render Token (RENDER)" -> name "Render Token", symbols ["RENDER"]; "Polygon (MATIC/POL)" -> ["MATIC","POL"]. */
export function splitAsset(raw: string): { name: string; symbols: string[] } {
  const m = raw.trim().match(/^(.*?)\s*\(\s*\$?([A-Za-z0-9.\-]{1,12}(?:\s*[\/,]\s*[A-Za-z0-9.\-]{1,12})*)\s*\)\s*$/);
  return m ? { name: m[1]!.trim(), symbols: m[2]!.toUpperCase().split(/\s*[\/,]\s*/) } : { name: raw.trim(), symbols: [] };
}

const WORDS = /\b(token|coin|crypto|cryptocurrency|network|protocol)\b/g;
const bare = (s: string): string => normName(s).replace(WORDS, " ").replace(/\s+/g, " ").trim();

interface GeckoHit {
  id: string;
  name: string;
  symbol: string;
  market_cap_rank: number | null;
}

/**
 * Tokens beyond the fixed large-asset table, found through CoinGecko's public search and confirmed by an exact
 * symbol or exact name; the best-ranked of several exact matches is used, and only ranked coins count.
 */
export function createTokens(ctx: Ctx) {
  async function search(q: string): Promise<GeckoHit[]> {
    const { status, json } = await fetchJson(ctx, `${GECKO}/search?query=${encodeURIComponent(q)}`, { headers: { accept: "application/json" } }).catch(() => ({ status: 0, json: null }));
    if (status !== 200 || !Array.isArray(json?.coins)) return [];
    return json.coins.filter((c: any) => c.id && c.market_cap_rank != null) as GeckoHit[];
  }

  /** CoinPaprika id for the same asset (exact symbol and name, active), for the cross-check; "" when unsure. */
  async function paprikaId(hit: GeckoHit): Promise<string> {
    const { status, json } = await fetchJson(ctx, `${PAPRIKA}/search/?q=${encodeURIComponent(hit.symbol)}&c=currencies&limit=10`).catch(() => ({ status: 0, json: null }));
    if (status !== 200 || !Array.isArray(json?.currencies)) return "";
    const same = json.currencies.filter((c: any) => c.is_active && String(c.symbol).toUpperCase() === hit.symbol.toUpperCase() && coreName(c.name) === coreName(hit.name));
    return same.length === 1 ? same[0].id : "";
  }

  const toCoin = async (hit: GeckoHit): Promise<Coin> => ({ symbol: hit.symbol.toUpperCase(), names: [hit.name], gecko: hit.id, paprika: await paprikaId(hit) });
  const best = (hits: GeckoHit[]): GeckoHit | null => (hits.length ? [...hits].sort((a, b) => a.market_cap_rank! - b.market_cap_rank!)[0]! : null);

  return {
    /** the symbol written in brackets, narrowed by the name when one is given */
    async bySymbol(symbol: string, name: string): Promise<Coin | null> {
      const exact = (await search(symbol)).filter((h) => h.symbol.toUpperCase() === symbol.toUpperCase());
      if (!exact.length) return null;
      const n = bare(name);
      const named = n ? exact.filter((h) => bare(h.name) === n || (Math.min(n.length, bare(h.name).length) >= 4 && (bare(h.name).includes(n) || n.includes(bare(h.name))))) : exact;
      const hit = best(named);
      return hit ? toCoin(hit) : null;
    },
    /** a bare token name that is no SEC registrant */
    async byName(name: string): Promise<Coin | null> {
      const n = bare(name);
      if (!n || EQUITY.test(name)) return null;
      const hit = best((await search(n)).filter((h) => bare(h.name) === n || h.id === n));
      return hit ? toCoin(hit) : null;
    },
  };
}

const EQUITY = /\b(stock|shares?|inc|corp|corporation|company|equity|nyse|nasdaq)\b/i;
