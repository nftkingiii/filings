import { day, fetchJson, HttpError, iso, type Ctx } from "./core.ts";
import { archiveUrl, type Edgar, type Issuer } from "./edgar.ts";
import { createMarkets } from "./markets.ts";
import { cryptoSignal, resembles } from "./resemble.ts";
import { createTokens, splitAsset } from "./tokens.ts";

interface Fact {
  start?: string;
  end: string;
  val: number;
  accn: string;
  fy: number | null;
  fp: string | null;
  form: string;
  filed: string;
}

export interface Picked extends Fact {
  tag: string;
}

const ANNUAL_FORMS = new Set(["10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A", "10-KT"]);
const REVENUE_TAGS = [
  "Revenues",
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "RevenueFromContractWithCustomerIncludingAssessedTax",
  "SalesRevenueNet",
  "RevenuesNetOfInterestExpense",
];
const DAY_MS = 86_400_000;

/** The most recent full fiscal year reported in an annual filing, across the candidate tags. */
export function latestAnnual(facts: any, tags: string[], unit: string): Picked | null {
  let best: Picked | null = null;
  for (const tag of tags) {
    const rows: Fact[] = facts?.facts?.["us-gaap"]?.[tag]?.units?.[unit] ?? [];
    for (const r of rows) {
      if (!ANNUAL_FORMS.has(r.form) || !r.start) continue;
      const days = (Date.parse(r.end) - Date.parse(r.start)) / DAY_MS;
      if (days < 340 || days > 380) continue;
      // the same year reappears as a comparative in later 10-Ks (with their fy); the first filing that reported it wins
      if (!best || r.end > best.end || (r.end === best.end && r.filed < best.filed)) best = { ...r, tag };
    }
  }
  return best;
}

/**
 * Shares outstanding: the newest of the cover-page figure (dei) and the balance-sheet figure (us-gaap), never older than
 * 400 days. Several cover-page values on one date are share classes and are summed.
 */
export function sharesOutstanding(facts: any, nowMs: number): { shares: number; as_of: string; accn: string; classes: number; source: string } | null {
  const cands: { shares: number; as_of: string; accn: string; classes: number; source: string; filed: string }[] = [];
  const cover: Fact[] = facts?.facts?.dei?.EntityCommonStockSharesOutstanding?.units?.shares ?? [];
  if (cover.length) {
    const latest = cover.reduce((a, b) => (b.end > a.end || (b.end === a.end && b.filed > a.filed) ? b : a));
    const same = cover.filter((r) => r.accn === latest.accn && r.end === latest.end);
    const values = [...new Set(same.map((r) => r.val))];
    const all = same.length > values.length ? same.map((r) => r.val) : values;
    cands.push({ shares: all.reduce((x, v) => x + v, 0), as_of: latest.end, accn: latest.accn, classes: all.length, source: "cover page", filed: latest.filed });
  }
  const bs: Fact[] = facts?.facts?.["us-gaap"]?.CommonStockSharesOutstanding?.units?.shares ?? [];
  if (bs.length) {
    const latest = bs.reduce((a, b) => (b.end > a.end || (b.end === a.end && b.filed > a.filed) ? b : a));
    cands.push({ shares: latest.val, as_of: latest.end, accn: latest.accn, classes: 1, source: "balance sheet", filed: latest.filed });
  }
  const fresh = cands.filter((c) => nowMs - Date.parse(c.as_of) <= 400 * DAY_MS && c.shares > 0);
  if (!fresh.length) return null;
  const best = fresh.reduce((a, b) => (b.as_of > a.as_of ? b : a));
  const { filed: _f, ...rest } = best;
  return rest;
}

interface Quote {
  price: number;
  time: number;
  volume: number | null;
  currency: string;
  previousClose: number | null;
}

const yahooUrl = (t: string) => `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?range=1d&interval=1d`;

async function quote(ctx: Ctx, ticker: string): Promise<Quote | null> {
  const { status, json } = await fetchJson(ctx, yahooUrl(ticker), { headers: { "user-agent": "Mozilla/5.0", accept: "application/json" } });
  const meta = json?.chart?.result?.[0]?.meta;
  if (status !== 200 || !meta || typeof meta.regularMarketPrice !== "number") return null;
  return {
    price: meta.regularMarketPrice,
    time: Number(meta.regularMarketTime) * 1000,
    volume: typeof meta.regularMarketVolume === "number" ? meta.regularMarketVolume : null,
    currency: String(meta.currency ?? ""),
    previousClose: typeof meta.chartPreviousClose === "number" && meta.chartPreviousClose > 0 ? meta.chartPreviousClose : null,
  };
}

// ---- crypto: a fixed table of large assets so a symbol is never matched to the wrong coin ----
export interface Coin {
  symbol: string;
  names: string[];
  gecko: string;
  paprika: string;
  /** name shown when the aggregator has renamed the asset */
  display?: string;
  /** the symbol alone is also a listed stock's, so only the name picks this coin */
  nameOnly?: boolean;
}
export const COINS: Coin[] = [
  { symbol: "BTC", names: ["bitcoin"], gecko: "bitcoin", paprika: "btc-bitcoin" },
  { symbol: "ETH", names: ["ethereum", "ether"], gecko: "ethereum", paprika: "eth-ethereum" },
  { symbol: "USDT", names: ["tether"], gecko: "tether", paprika: "usdt-tether" },
  { symbol: "XRP", names: ["ripple", "xrp"], gecko: "ripple", paprika: "xrp-xrp" },
  { symbol: "BNB", names: ["bnb", "binance coin"], gecko: "binancecoin", paprika: "bnb-binance-coin" },
  { symbol: "SOL", names: ["solana"], gecko: "solana", paprika: "sol-solana" },
  { symbol: "USDC", names: ["usd coin"], gecko: "usd-coin", paprika: "usdc-usd-coin" },
  { symbol: "DOGE", names: ["dogecoin"], gecko: "dogecoin", paprika: "doge-dogecoin" },
  { symbol: "ADA", names: ["cardano"], gecko: "cardano", paprika: "ada-cardano" },
  { symbol: "TRX", names: ["tron"], gecko: "tron", paprika: "trx-tron" },
  { symbol: "LINK", names: ["chainlink"], gecko: "chainlink", paprika: "link-chainlink" },
  { symbol: "AVAX", names: ["avalanche"], gecko: "avalanche-2", paprika: "avax-avalanche" },
  { symbol: "DOT", names: ["polkadot"], gecko: "polkadot", paprika: "dot-polkadot" },
  { symbol: "LTC", names: ["litecoin"], gecko: "litecoin", paprika: "ltc-litecoin" },
  { symbol: "BCH", names: ["bitcoin cash"], gecko: "bitcoin-cash", paprika: "bch-bitcoin-cash" },
  { symbol: "XLM", names: ["stellar", "stellar lumens"], gecko: "stellar", paprika: "xlm-stellar" },
  { symbol: "DAI", names: ["dai"], gecko: "dai", paprika: "dai-dai" },
  { symbol: "UNI", names: ["uniswap"], gecko: "uniswap", paprika: "uni-uniswap" },
  { symbol: "POL", names: ["polygon", "polygon network", "polygon ecosystem", "matic"], gecko: "polygon-ecosystem-token", paprika: "pol-polygon-ecosystem-token", display: "Polygon" },
  { symbol: "TON", names: ["toncoin", "the open network", "open network", "ton"], gecko: "the-open-network", paprika: "toncoin-the-open-network", display: "Toncoin" },
  { symbol: "VET", names: ["vechain"], gecko: "vechain", paprika: "vet-vechain", nameOnly: true },
  { symbol: "RENDER", names: ["render", "render network"], gecko: "render-token", paprika: "rndr-render-token", nameOnly: true },
];

export const EQUITY_WORDS = /\b(stock|shares?|inc|corp|corporation|company|equity|nyse|nasdaq)\b/i;

export function findCoin(raw: string): Coin | null {
  const s = raw.toLowerCase().replace(/\b(token|coin|crypto|cryptocurrency|price|market cap|usd)\b/g, " ").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  if (!s || EQUITY_WORDS.test(raw)) return null;
  const byName = COINS.find((c) => c.names.includes(s));
  if (byName) return byName;
  const bySymbol = COINS.find((c) => !c.nameOnly && c.symbol.toLowerCase() === s);
  return bySymbol ?? null;
}

export const SYMBOL_ALIASES: Record<string, string> = { MATIC: "POL", GRAM: "TON" };

/** A table coin for "Name (SYM)": the name must be that coin's and the symbol must agree; with no name, the symbol. */
export function tableCoin(name: string, symbols: string[]): Coin | null {
  const syms = symbols.map((x) => SYMBOL_ALIASES[x] ?? x);
  if (!name) return findCoin(syms[0] ?? "");
  const c = findCoin(name);
  return c && syms.includes(c.symbol) ? c : null;
}

export async function cryptoFinancials(ctx: Ctx, coin: Coin, input: string): Promise<Record<string, unknown>> {
  const [g, p] = await Promise.all([
    fetchJson(ctx, `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${coin.gecko}`, { headers: { accept: "application/json" } }).catch(() => null),
    coin.paprika ? fetchJson(ctx, `https://api.coinpaprika.com/v1/tickers/${coin.paprika}?quotes=USD`).catch(() => null) : Promise.resolve(null),
  ]);
  const gRow = g?.status === 200 && Array.isArray(g.json) ? g.json[0] : null;
  const gecko = gRow && typeof gRow.market_cap === "number" && gRow.market_cap > 0 ? gRow : null;
  const pq = p?.status === 200 ? p.json?.quotes?.USD : null;
  const paprika = pq && typeof pq.market_cap === "number" && pq.market_cap > 0 ? { ...pq, last_updated: p!.json.last_updated } : null;
  if (!gecko && !paprika) throw new HttpError(502, "sources_unavailable", { sources: ["coingecko", "coinpaprika"] });

  const mcap = gecko ? gecko.market_cap : paprika.market_cap;
  const other = gecko && paprika ? paprika.market_cap : null;
  const diff = other != null ? Math.round((Math.abs(mcap - other) / mcap) * 10000) / 100 : null;
  const asOf = gecko?.last_updated ?? paprika?.last_updated ?? iso(ctx.now());
  const price = gecko ? gecko.current_price : paprika.price;
  const rawChange = gecko ? gecko.price_change_percentage_24h : paprika.percent_change_24h;
  const change = typeof rawChange === "number" ? Math.round(rawChange * 100) / 100 : null;
  const rank: number | null = gecko?.market_cap_rank ?? null;
  return {
    asset: `${coin.display ?? gecko?.name ?? coin.names[0]!.replace(/\b[a-z]/g, (c) => c.toUpperCase())} (${coin.symbol})`,
    asset_type: "crypto",
    query: input,
    market_cap_usd: Math.round(mcap),
    volume_24h_usd: Math.round(gecko ? gecko.total_volume : paprika.volume_24h),
    price_usd: price,
    change_24h_pct: change,
    market_cap_rank: rank,
    circulating_supply: gecko ? gecko.circulating_supply : null,
    metrics: [
      rank != null ? `rank ${rank} by market cap` : null,
      `price $${price}`,
      change != null ? `24h change ${signed(change)}` : null,
      typeof gecko?.fully_diluted_valuation === "number" ? `fully diluted valuation $${fmt(Math.round(gecko.fully_diluted_valuation))}` : null,
      gecko?.circulating_supply != null ? `circulating supply ${fmt(Math.round(gecko.circulating_supply))} ${coin.symbol}` : null,
    ]
      .filter(Boolean)
      .join("; "),
    source: gecko ? "coingecko" : "coinpaprika",
    cross_check_market_cap_usd: other != null ? Math.round(other) : null,
    cross_check_difference_pct: diff,
    as_of: typeof asOf === "string" ? asOf.replace(/\.\d{3}Z$/, "Z") : iso(ctx.now()),
  };
}

const fmt = (n: number | null | undefined): string => (n == null ? "n/a" : n.toLocaleString("en-US"));
const signed = (pct: number): string => `${pct > 0 ? "+" : ""}${pct}%`;

export function createFinancials(ctx: Ctx, edgar: Edgar) {
  const markets = createMarkets(ctx);
  const tokens = createTokens(ctx);
  /** the title, else a former name ("MicroStrategy" for Strategy Inc) */
  async function nameFits(name: string, issuer: Issuer, symbol: string): Promise<boolean> {
    if (resembles(name, [issuer.name], symbol)) return true;
    const sub = await edgar.submissions(issuer.cik);
    return resembles(name, (sub?.formerNames ?? []).map((f: any) => f.name), symbol);
  }
  async function secByTicker(name: string, symbol: string): Promise<{ issuer: Issuer | null; fits: boolean }> {
    const issuer = await edgar.resolve(`(${symbol})`).catch((e) => {
      if (e instanceof HttpError && e.code === "unknown_ticker") return null;
      throw e;
    });
    return { issuer, fits: issuer != null && (await nameFits(name, issuer, symbol)) };
  }

  return async function financials(assetRaw: string): Promise<Record<string, unknown>> {
    const input = assetRaw.trim();
    if (!input) throw new HttpError(400, "missing_asset");
    const { name, symbols } = splitAsset(input);

    // 1. the large-asset table: the whole input, or "Name (SYMBOL)" where name and symbol agree
    const coin = symbols.length ? tableCoin(name, symbols) : findCoin(input);
    if (coin) return cryptoFinancials(ctx, coin, input);

    let issuer: Issuer;
    if (symbols.length) {
      // 2. "Name (SYMBOL)": the name decides between the SEC ticker and a token with that symbol
      const listed = await secByTicker(name, symbols[0]!);
      const crypto = cryptoSignal(name) && !EQUITY_WORDS.test(name);
      if (crypto || (!listed.fits && !EQUITY_WORDS.test(name))) {
        for (const sym of symbols) {
          const t = await tokens.bySymbol(sym, name);
          if (t) return cryptoFinancials(ctx, t, input);
        }
      }
      if (listed.fits) issuer = listed.issuer!;
      else {
        // the ticker is someone else's: only a registrant whose name resembles the one asked may answer
        const named = name ? await edgar.resolve(name).catch(() => null) : null;
        if (!named || !(await nameFits(name, named, symbols[0]!))) {
          throw new HttpError(404, "name_ticker_mismatch", {
            asset: input,
            ticker_belongs_to: listed.issuer?.name ?? null,
            note: "No token or SEC registrant matches both the name and the symbol, so none is answered.",
          });
        }
        issuer = named;
      }
    } else {
      // 3. a country or the world: total stock-market capitalisation
      const market = await markets(input);
      if (market) return market;
      // 4. a US-listed company; a bare name that is no registrant may still be a token
      try {
        issuer = await edgar.resolve(input, true);
      } catch (e) {
        if (e instanceof HttpError && (e.code === "unknown_company" || e.code === "unknown_ticker")) {
          const t = await tokens.byName(name || input);
          if (t) return cryptoFinancials(ctx, t, input);
        }
        throw e;
      }
    }

    const facts = await edgar.facts(issuer.cik);
    if (!facts) throw new HttpError(404, "no_xbrl_financials", { company: issuer.name, cik: issuer.cik });

    const shares = sharesOutstanding(facts, ctx.now());
    // annual results older than two years are stale (a filer that stopped using US-GAAP tags leaves its last old year): left out, not shown as "latest"
    const cutoff = new Date(ctx.now() - 2 * 365 * 86400_000).toISOString().slice(0, 10);
    const recent = <T extends { end: string }>(a: T | null): T | null => (a && a.end >= cutoff ? a : null);
    const revenue = recent(latestAnnual(facts, REVENUE_TAGS, "USD"));
    const income = recent(latestAnnual(facts, ["NetIncomeLoss", "ProfitLoss"], "USD"));
    const eps = recent(latestAnnual(facts, ["EarningsPerShareDiluted", "EarningsPerShareBasic"], "USD/shares"));
    if (!shares) throw new HttpError(422, "no_current_shares_outstanding", { company: facts.entityName ?? issuer.name, cik: issuer.cik, note: "No share count dated within the last 400 days is tagged in its XBRL filings, so market cap is not guessed." });
    if (!issuer.tickers.length) throw new HttpError(422, "not_listed", { company: facts.entityName ?? issuer.name, cik: issuer.cik });

    // Several share classes are only summed when every listed class trades at about the same price.
    const listed = issuer.tickers.slice(0, 3);
    const quotes = (await Promise.all(listed.map((t) => quote(ctx, t)))).map((q, i) => ({ ticker: listed[i]!, q }));
    const priced = quotes.filter((x): x is { ticker: string; q: Quote } => x.q != null && x.q.currency === "USD");
    if (!priced.length) throw new HttpError(502, "price_unavailable", { tickers: listed });
    const primary = priced[0]!;
    if (ctx.now() - primary.q.time > 7 * DAY_MS) throw new HttpError(422, "stale_price", { ticker: primary.ticker, price_time: iso(primary.q.time) });
    if (shares.classes > 1) {
      const ps = priced.map((x) => x.q.price);
      if (priced.length < shares.classes || Math.max(...ps) / Math.min(...ps) > 1.05) {
        throw new HttpError(422, "share_classes_priced_differently", {
          company: facts.entityName ?? issuer.name,
          tickers: priced.map((x) => `${x.ticker} $${x.q.price}`),
        });
      }
    }

    // A foreign private issuer (20-F filer) is listed in the US through ADRs, each worth a fixed number of ordinary shares that no SEC
    // data states; ordinary shares times an ADR price can be off by the ratio (Toyota's ADR is 10 shares), so no market cap is given.
    const sub = await edgar.submissions(issuer.cik).catch(() => null);
    const forms: string[] = sub?.filings?.recent?.form ?? [];
    if (forms.slice(0, 200).some((f) => /^20-F/.test(f)) && !forms.slice(0, 200).some((f) => /^10-K/.test(f))) {
      throw new HttpError(422, "adr_ratio_unknown", {
        company: facts.entityName ?? issuer.name,
        cik: issuer.cik,
        note: `${facts.entityName ?? issuer.name} reports on Form 20-F, so its US ticker is most likely an ADR worth a fixed number of ordinary shares; SEC data gives the ordinary share count but not that ratio, so market capitalisation is not computed (ADR price $${primary.q.price}, ${shares.shares} ordinary shares reported)`,
      });
    }
    const marketCap = Math.round(shares.shares * primary.q.price);
    const annual = revenue ?? income ?? eps;
    const change = primary.q.previousClose != null ? Math.round((primary.q.price / primary.q.previousClose - 1) * 10000) / 100 : null;
    const metrics = [
      `share price $${primary.q.price} (${primary.ticker})`,
      change != null ? `change on the day ${signed(change)}` : null,
      revenue ? `revenue $${fmt(revenue.val)}` : null,
      income ? `net income $${fmt(income.val)}` : null,
      eps ? `diluted EPS $${eps.val}` : null,
      annual ? `fiscal year ${annual.fy ?? annual.end.slice(0, 4)} ending ${annual.end} (${annual.form}, accession ${annual.accn})` : null,
      `shares outstanding ${fmt(shares.shares)} as of ${shares.as_of} (${shares.source})`,
    ]
      .filter(Boolean)
      .join("; ");

    return {
      asset: `${facts.entityName ?? issuer.name} (${primary.ticker})`,
      asset_type: "us_listed_company",
      query: input,
      company: facts.entityName ?? issuer.name,
      cik: issuer.cik,
      ticker: primary.ticker,
      matched_by: issuer.matched_by,
      alternatives: issuer.alternatives ?? [],
      market_cap_usd: marketCap,
      volume_24h_usd: primary.q.volume != null ? Math.round(primary.q.volume * primary.q.price) : null,
      price_usd: primary.q.price,
      change_24h_pct: change,
      price_as_of: iso(primary.q.time),
      shares_outstanding: shares.shares,
      shares_as_of: shares.as_of,
      shares_source: shares.source,
      share_classes: shares.classes,
      revenue_usd: revenue?.val ?? null,
      revenue_tag: revenue?.tag ?? null,
      net_income_usd: income?.val ?? null,
      eps_diluted: eps?.val ?? null,
      fiscal_year: annual?.fy ?? null,
      fiscal_period: annual?.fp ?? null,
      period_start: annual?.start ?? null,
      period_end: annual?.end ?? null,
      form: annual?.form ?? null,
      filed: annual?.filed ?? null,
      accession_number: annual?.accn ?? null,
      filing_url: annual ? archiveUrl(issuer.cik, annual.accn) : null,
      metrics,
      as_of: day(primary.q.time),
    };
  };
}
