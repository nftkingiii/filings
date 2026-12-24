import { coreName, EDGAR_UA, fetchJson, HttpError, normName, TtlCache, type Ctx, sameCompany, nameSpellings } from "./core.ts";

export interface Issuer {
  cik: number;
  name: string;
  tickers: string[];
  matched_by: "ticker" | "cik" | "name" | "name prefix";
  /** other registrants the same words could mean, when the best of several was taken */
  alternatives?: string[];
}

interface TickerRow {
  cik_str: number;
  ticker: string;
  title: string;
}

export const TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
export const cik10 = (cik: number): string => String(cik).padStart(10, "0");
export const factsUrl = (cik: number): string => `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik10(cik)}.json`;
export const submissionsUrl = (cik: number): string => `https://data.sec.gov/submissions/CIK${cik10(cik)}.json`;
export const archiveUrl = (cik: number, accession: string, doc?: string): string =>
  `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replace(/-/g, "")}/${doc || `${accession}-index.htm`}`;

const edgarInit: RequestInit = { headers: { "user-agent": EDGAR_UA, accept: "application/json" } };

export async function edgarJson(ctx: Ctx, url: string): Promise<any | null> {
  const { status, json } = await fetchJson(ctx, url, edgarInit);
  if (status === 404) return null;
  if (status === 429 || status === 403) throw new HttpError(503, "sec_rate_limited");
  if (status !== 200 || !json) throw new HttpError(502, "sec_unavailable", { upstream_status: status });
  return json;
}

interface Directory {
  byTicker: Map<string, TickerRow[]>;
  byCik: Map<number, TickerRow[]>;
  rows: TickerRow[];
}

// Words that describe the question rather than name the company.
const NOISE = /\b(stock|stocks|shares?|equity|company|corporation's|sec|edgar|filings?|fundamentals|financials?|market cap(italisation|italization)?|ticker|nyse|nasdaq)\b/gi;

/** EDGAR marks same-named registrants with a state or similar tag, "QUALCOMM INC/DE"; it is not part of the name. */
const bare = (title: string): string => title.replace(/\s*\/\s*[A-Z]{2,4}\s*\/?\s*$/i, "").trim() || title;

export function createEdgar(ctx: Ctx) {
  const dirCache = new TtlCache<Directory>(12 * 3600_000, ctx.now, 2);
  const docCache = new TtlCache<any>(30 * 60_000, ctx.now, 200);

  async function directory(): Promise<Directory> {
    const hit = dirCache.get("d");
    if (hit) return hit;
    const json = await edgarJson(ctx, TICKERS_URL);
    if (!json) throw new HttpError(502, "sec_unavailable");
    const rows = Object.values(json) as TickerRow[];
    const byTicker = new Map<string, TickerRow[]>();
    const byCik = new Map<number, TickerRow[]>();
    for (const r of rows) {
      byTicker.set(r.ticker.toUpperCase(), [...(byTicker.get(r.ticker.toUpperCase()) ?? []), r]);
      byCik.set(r.cik_str, [...(byCik.get(r.cik_str) ?? []), r]);
    }
    const d = { byTicker, byCik, rows };
    dirCache.set("d", d);
    return d;
  }

  async function cached(url: string): Promise<any | null> {
    const hit = docCache.get(url);
    if (hit !== undefined) return hit;
    const json = await edgarJson(ctx, url);
    docCache.set(url, json);
    return json;
  }

  const issuerOf = (d: Directory, cik: number, matched_by: Issuer["matched_by"]): Issuer => {
    const rows = d.byCik.get(cik) ?? [];
    return { cik, name: rows[0]?.title ?? "", tickers: rows.map((r) => r.ticker), matched_by };
  };

  /**
   * Ticker, CIK or company name -> one SEC registrant. Text that mixes them, "XOM (EXXON MOBIL CORP, CIK 0000034088)",
   * is read piece by piece: a stated CIK first, then the whole text, then what is outside and inside the brackets.
   */
  async function resolve(raw: string, bestEffort = false): Promise<Issuer> {
    const cik = raw.match(/\bcik\s*(?:no\.?|number|#)?\s*[:=]?\s*0*(\d{1,10})\b/i);
    if (cik) {
      try {
        return await resolveOne(cik[1]!, bestEffort);
      } catch (e) {
        if (!(e instanceof HttpError && e.code === "unknown_company")) throw e;
      }
    }
    const text = raw.replace(/\bcik\s*(?:no\.?|number|#)?\s*[:=]?\s*\d{1,10}\b/gi, " ").replace(/[,;:\s]+(?=\)|$)/g, "").trim() || raw;
    const inside = [...text.matchAll(/\(([^)]*)\)/g)].flatMap((m) => m[1]!.split(/[,;]/));
    const outside = text.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
    const pieces = [text, outside, ...inside, ...outside.split(/\s*[;|]\s*|\s+-\s+/)].map((s) => s.replace(/^(?:formerly|fka|aka|d\/b\/a|dba|(?:nyse|nasdaq|amex|otc)(?:\s*(?:gs|gm|cm|american|arca))?\s*:)\s*/i, "").trim());
    let first: unknown;
    for (const piece of [...new Set(pieces)]) {
      if (piece.length < 1) continue;
      try {
        return await resolveOne(piece, bestEffort);
      } catch (e) {
        if (!(e instanceof HttpError && (e.code === "unknown_company" || e.code === "unknown_ticker"))) throw e;
        first ??= e;
      }
    }
    throw first ?? new HttpError(400, "missing_company");
  }

  async function resolveOne(raw: string, bestEffort = false): Promise<Issuer> {
    const input = raw.trim();
    if (!input) throw new HttpError(400, "missing_company");
    const d = await directory();

    const cikM = input.match(/^(?:cik\s*:?\s*)?(\d{1,10})$/i);
    if (cikM) {
      const cik = Number(cikM[1]);
      if (d.byCik.has(cik)) return issuerOf(d, cik, "cik");
      const sub = await cached(submissionsUrl(cik));
      if (!sub) throw new HttpError(404, "unknown_company", { company: input });
      return { cik, name: sub.name, tickers: sub.tickers ?? [], matched_by: "cik" };
    }

    const tickerOf = (t: string) => d.byTicker.get(t.toUpperCase().replace(/\./g, "-"))?.[0];
    const explicit = input.match(/\(([A-Za-z][A-Za-z0-9.\-]{0,9})\)|\$([A-Za-z][A-Za-z0-9.\-]{0,9})\b|\b(?:ticker|symbol)\s*:?\s*([A-Za-z][A-Za-z0-9.\-]{0,9})\b/i);
    const explicitTicker = explicit ? (explicit[1] ?? explicit[2] ?? explicit[3])! : null;
    if (explicitTicker) {
      const row = tickerOf(explicitTicker);
      if (row) return issuerOf(d, row.cik_str, "ticker");
      throw new HttpError(404, "unknown_ticker", { ticker: explicitTicker.toUpperCase() });
    }

    const looksLikeTicker = /^[A-Z][A-Z0-9.\-]{0,9}$/.test(input);
    if (looksLikeTicker) {
      const row = tickerOf(input);
      if (row) return issuerOf(d, row.cik_str, "ticker");
    }

    const name = bare(input).replace(NOISE, " ").replace(/\s+/g, " ").trim() || input;
    const full = normName(name);
    const core = coreName(name);
    const pick = (test: (r: TickerRow) => boolean): number[] => [...new Set(d.rows.filter(test).map((r) => r.cik_str))];

    // a name that carries its legal form ("NEXT PLC") is a complete name: it never stands for a longer one
    const complete = normName(name) !== core;
    const tiers: [number[], Issuer["matched_by"]][] = [
      [pick((r) => normName(bare(r.title)) === full), "name"],
      [pick((r) => sameCompany(bare(r.title), name)), "name"],
    ];
    if (!complete) tiers.push([pick((r) => (coreName(bare(r.title)) + " ").startsWith(core + " ")), "name prefix"]);
    for (const [ciks, how] of tiers) {
      if (ciks.length === 1) return issuerOf(d, ciks[0]!, how);
      if (ciks.length > 1) {
        const asTicker = tickerOf(name);
        if (asTicker && ciks.includes(asTicker.cik_str)) return issuerOf(d, asTicker.cik_str, "ticker");
        const describe = (c: number): string => {
          const i = issuerOf(d, c, how);
          return `${i.name} (CIK ${c}, ${i.tickers.join("/")})`;
        };
        if (!bestEffort) throw new HttpError(409, "ambiguous_company", { company: input, candidates: ciks.slice(0, 10).map(describe) });
        // the best of several: the plainest name (fewest extra words), then the lowest CIK, i.e. the oldest registrant
        // (fewest words), then the registrant with more listed securities (a group parent over a small fund), then the oldest
        const words = (c: number): number => coreName(issuerOf(d, c, how).name).split(" ").length;
        const listed = (c: number): number => issuerOf(d, c, how).tickers.length;
        const ranked = [...ciks].sort((a, b) => words(a) - words(b) || listed(b) - listed(a) || a - b);
        return { ...issuerOf(d, ranked[0]!, how), alternatives: ranked.slice(1, 9).map(describe) };
      }
    }

    // A bare word that is a listed ticker but not a name ("msft") is still a ticker.
    if (/^[A-Za-z][A-Za-z0-9.\-]{0,9}$/.test(name)) {
      const row = tickerOf(name);
      if (row) return issuerOf(d, row.cik_str, "ticker");
      throw new HttpError(404, "unknown_ticker", { ticker: name.toUpperCase() });
    }
    throw new HttpError(404, "unknown_company", { company: input });
  }

  return {
    resolve,
    facts: (cik: number) => cached(factsUrl(cik)),
    submissions: (cik: number) => cached(submissionsUrl(cik)),
    extraSubmissions: (name: string) => cached(`https://data.sec.gov/submissions/${name}`),
  };
}

export type Edgar = ReturnType<typeof createEdgar>;
