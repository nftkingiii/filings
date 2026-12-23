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
  let text: string;
  try {
    text = await res.text(); // the body can stall after the headers arrived: the same timeout applies
  } catch {
    throw new HttpError(502, "source_unreachable", { source: new URL(url).host });
  }
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body: leave null */
  }
  return { status: res.status, json };
}

const SUFFIX: Record<string, string> = {
  "public limited company": "plc",
  incorporated: "inc",
  corporation: "corp",
  company: "co",
  limited: "ltd",
  "l l c": "llc",
  "aktiengesellschaft": "ag",
  "societas europaea": "se",
  "gesellschaft mit beschrankter haftung": "gmbh",
  "gesellschaft mit beschränkter haftung": "gmbh",
  "societe anonyme": "sa",
  "société anonyme": "sa",
  "societa per azioni": "spa",
  "società per azioni": "spa",
  "naamloze vennootschap": "nv",
  "besloten vennootschap": "bv",
  "kabushiki kaisha": "kk",
  "kabushiki gaisha": "kk",
  "limited liability company": "llc",
  aktiebolaget: "ab", // Swedish: "Aktiebolaget Volvo" is "Volvo AB" with the form in front
  aktiebolag: "ab",
  osakeyhtio: "oy",
  osakeyhtiö: "oy",
  aktieselskab: "as",
  aksjeselskap: "as",
  allmennaksjeselskap: "asa",
  "sociedad limitada": "sl",
  "societe par actions simplifiee": "sas",
  "kommanditgesellschaft auf aktien": "kgaa",
};
const LEGAL_SUFFIXES = new Set([
  "inc", "corp", "co", "ltd", "llc", "plc", "lp", "llp", "sa", "ag", "se", "nv", "bv", "gmbh", "spa", "ab", "asa",
  "oyj", "as", "kk", "sas", "sarl", "srl", "pte", "pty", "bhd", "tbk", "ltda", "kgaa", "cv", "de",
  "oy", "sl", "aps", "kg", "publ",
]);

/** Lower-case, punctuation-free, with legal suffixes spelled one way ("Incorporated" -> "inc"). */
export function normName(raw: string): string {
  let s = ` ${raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()} `
    .replace(/\/[a-z]{2}\//g, " ") // EDGAR state tags such as /DE/
    .replace(/&/g, " and ")
    .replace(/[.,'’"()\/\\:;!?]/g, " ")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ");
  for (const [long, short] of Object.entries(SUFFIX)) s = s.replace(new RegExp(` ${long} `, "g"), ` ${short} `);
  s = s.replace(/^ the /, " ");
  return s.trim().replace(/\b([a-z]) (?=[a-z]\b)/g, "$1"); // "s a" -> "sa", "n v" -> "nv"
}

/** The trailing legal form of a name in its canonical spelling ("Siemens Aktiengesellschaft" -> "ag"), or "" when it has none. */
export function formOf(raw: string): string {
  const parts = normName(raw).split(" ");
  const forms: string[] = [];
  while (parts.length > 1 && LEGAL_SUFFIXES.has(parts[parts.length - 1]!)) forms.unshift(parts.pop()!);
  const head = normName(raw).split(" ")[0]!;
  if (!forms.length && parts.length > 1 && ["ab", "oy", "as", "asa"].includes(head)) forms.push(head); // a form written in front: "Aktiebolaget Volvo"
  return forms.filter((f) => f !== "publ").join(" "); // "(publ)" says the company is listed, not what form it has
}

/** Spelled-out and abbreviated forms of the legal form at the end of a name, for searching a register that holds one spelling. */
const FORM_SPELLINGS: [string, string[]][] = [
  ["ab", ["Aktiebolag"]], ["as", ["Aksjeselskap"]], ["asa", ["Allmennaksjeselskap"]], ["oy", ["Osakeyhtiö"]], ["ag", ["Aktiengesellschaft"]], ["gmbh", ["Gesellschaft mit beschränkter Haftung"]], ["ltd", ["Limited"]], ["inc", ["Incorporated"]],
  ["corp", ["Corporation"]], ["co", ["Company"]], ["sa", ["Société Anonyme"]], ["spa", ["Società per Azioni"]], ["nv", ["Naamloze Vennootschap"]],
  ["bv", ["Besloten Vennootschap"]], ["kk", ["Kabushiki Kaisha"]], ["se", ["Societas Europaea"]], ["plc", ["Public Limited Company"]], ["llc", ["Limited Liability Company"]],
];
export function nameSpellings(raw: string): string[] {
  const form = formOf(raw);
  const base = coreName(raw);
  const out = new Set<string>([raw.trim()]);
  const shown = raw.trim().replace(/[.,]+$/, "");
  const stem = shown.split(/\s+/).slice(0, Math.max(1, base.split(" ").length)).join(" ").replace(/[\s.,;:]+$/, "");
  if (form) {
    for (const [short, longs] of FORM_SPELLINGS) {
      if (short !== form) continue;
      for (const l of longs) out.add(`${stem} ${l}`);
      out.add(`${stem} ${short.toUpperCase()}`);
    }
    out.add(stem);
  }
  return [...out];
}

/** Two names are the same company name: equal ignoring legal-form words, and the legal forms agree when both give one ("Siemens AG" is not "Siemens plc"). */
export function sameCompany(a: string, b: string): boolean {
  if (coreName(a) !== coreName(b)) return false;
  const fa = formOf(a);
  const fb = formOf(b);
  return !fa || !fb || fa === fb;
}

/** normName without trailing legal-form words: "Apple Inc." and "Apple" both become "apple". */
export function coreName(raw: string): string {
  const parts = normName(raw).split(" ");
  while (parts.length > 1 && LEGAL_SUFFIXES.has(parts[parts.length - 1]!)) parts.pop();
  if (parts.length > 1 && ["ab", "oy", "as", "asa"].includes(parts[0]!)) parts.shift(); // "Aktiebolaget Volvo"
  return parts.join(" ");
}
