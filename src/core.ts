export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface Ctx {
  fetch: FetchFn;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

/** SEC asks automated clients to declare themselves; this names the tool without any personal contact. */
export const EDGAR_UA = "Filings-miner/0.1 (public EDGAR data reader)";

export const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
export const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export class TtlCache<V> {
  private m = new Map<string, { v: V; at: number }>();
  constructor(
    private ttlMs: number,
    private now: () => number,
    private max = 500,
  ) {}
  get(k: string): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (this.now() - e.at >= this.ttlMs) {
      this.m.delete(k);
      return undefined;
    }
    return e.v;
  }
  set(k: string, v: V): void {
    if (this.m.size >= this.max) this.m.clear();
    this.m.set(k, { v, at: this.now() });
  }
}

export async function fetchJson(ctx: Ctx, url: string, init?: RequestInit): Promise<{ status: number; json: any }> {
  let res: Response;
  try {
    res = await ctx.fetch(url, { ...init, signal: AbortSignal.timeout(ctx.timeoutMs) });
  } catch {
    throw new HttpError(502, "source_unreachable", { source: new URL(url).host });
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body: leave null */
  }
  return { status: res.status, json };
}

const SUFFIX: Record<string, string> = {
  incorporated: "inc",
  corporation: "corp",
  company: "co",
  limited: "ltd",
  "l l c": "llc",
  "public limited company": "plc",
  "aktiengesellschaft": "ag",
  "societas europaea": "se",
};
const LEGAL_SUFFIXES = new Set([
  "inc", "corp", "co", "ltd", "llc", "plc", "lp", "llp", "sa", "ag", "se", "nv", "bv", "gmbh", "spa", "ab", "asa",
  "oyj", "as", "kk", "sas", "sarl", "srl", "pte", "pty", "bhd", "tbk", "ltda", "kgaa", "cv", "de",
]);

/** Lower-case, punctuation-free, with legal suffixes spelled one way ("Incorporated" -> "inc"). */
export function normName(raw: string): string {
  let s = ` ${raw.toLowerCase()} `
    .replace(/\/[a-z]{2}\//g, " ") // EDGAR state tags such as /DE/
    .replace(/&/g, " and ")
    .replace(/[.,'’"()\/\\:;!?]/g, " ")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ");
  for (const [long, short] of Object.entries(SUFFIX)) s = s.replace(new RegExp(` ${long} `, "g"), ` ${short} `);
  s = s.replace(/^ the /, " ");
  return s.trim().replace(/\b([a-z]) (?=[a-z]\b)/g, "$1"); // "s a" -> "sa", "n v" -> "nv"
}

/** normName without trailing legal-form words: "Apple Inc." and "Apple" both become "apple". */
export function coreName(raw: string): string {
  const parts = normName(raw).split(" ");
  while (parts.length > 1 && LEGAL_SUFFIXES.has(parts[parts.length - 1]!)) parts.pop();
  return parts.join(" ");
}
