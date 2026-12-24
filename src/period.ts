import { day, HttpError } from "./core.ts";

export interface Period {
  start: string; // inclusive, YYYY-MM-DD
  end: string; // inclusive, YYYY-MM-DD
  label: string;
  latest: boolean; // "latest" / "most recent": only the newest matching filing counts
  take?: number; // "last 3 filings": only the newest N
  form?: string; // a form type written into the period, "latest 10-Q"
  fiscalEnd?: string; // "fiscal year ended 1 February 2025": the report date being asked about
}

const DAY = 86_400_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MON = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const WORD_NUM: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, eighteen: 18, twenty: 20, "twenty-four": 24, thirty: 30, "thirty-six": 36, sixty: 60, ninety: 90 };
const NUM = `\\d+|${Object.keys(WORD_NUM).join("|")}`;
const num = (v: string | undefined): number => (v == null ? 1 : (WORD_NUM[v] ?? +v));
const ORDINAL: Record<string, number> = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4, final: 4, last: 4 };
const FORMS = /\b(?:form\s+)?(10-?k(?:t)?(?:\/a)?|10-?q(?:\/a)?|8-?k(?:\/a)?|20-?f(?:\/a)?|40-?f(?:\/a)?|6-?k|11-?k|13f(?:-hr)?|def\s?14a|s-[1348](?:\/a)?|424b\d|sc(?:hedule)?\s?13[dg](?:\/a)?)(?:'?s)?(?![\w-])/;

const utc = (y: number, m: number, d: number): number => Date.UTC(y, m, d);
const lastDay = (y: number, m: number): number => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
const year4 = (s: string): number => (s.length === 2 ? (+s > 69 ? 1900 : 2000) + +s : +s);
const mon = (s: string): number => MONTHS.indexOf(s.slice(0, 3));

type Span = { from: number; to: number };

function date(y: number, m: number, d: number): Span | null {
  if (m < 0 || m > 11 || d < 1 || d > lastDay(y, m)) return null;
  const t = utc(y, m, d);
  return { from: t, to: t };
}
const months = (y: number, first: number, count: number): Span => ({ from: utc(y, first, 1), to: utc(y, first + count - 1, lastDay(y, first + count - 1)) });

function shift(t: number, unit: string, n: number): number {
  if (unit === "day") return t + n * DAY;
  if (unit === "week") return t + 7 * n * DAY;
  const d = new Date(t);
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + n * ({ month: 1, quarter: 3, year: 12 }[unit] ?? 0);
  const y = Math.floor(total / 12);
  const m = total - y * 12;
  // the last day of a month stays the last day of the month it moves to
  const atEnd = d.getUTCDate() === lastDay(d.getUTCFullYear(), d.getUTCMonth());
  return utc(y, m, atEnd ? lastDay(y, m) : Math.min(d.getUTCDate(), lastDay(y, m)));
}

/** One date expression -> its first and last day. `yearHint` fills in a year the expression leaves out. */
function span(expr: string, today: number, yearHint?: number): Span | null {
  const s = expr
    .trim()
    .replace(/^(?:on|of|in|the|as of|as at|dated)\s+/g, "")
    .replace(/^(?:fiscal year|financial year|calendar year|fiscal|calendar|fy|cy|year)\s*(?=\d)/, "")
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/g, "$1")
    .replace(/[,.]+$/, "")
    .trim();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?:[t ]\d{2}:\d{2}[\d:.]*(?:z|[+-]\d{2}:?\d{2})?)?$/))) return date(+m[1]!, +m[2]! - 1, +m[3]!);
  if ((m = s.match(/^((?:19|20)\d{2})(\d{2})(\d{2})$/))) return date(+m[1]!, +m[2]! - 1, +m[3]!);
  if ((m = s.match(/^(\d{4})[-\/](\d{1,2})$/)) && +m[2]! >= 1 && +m[2]! <= 12) return months(+m[1]!, +m[2]! - 1, 1);
  if ((m = s.match(/^((?:19|20)\d{2})$/)) || (m = expr.trim().match(/^(?:fy|cy|fiscal(?: year)?)\s*'?(\d{2})$/))) return months(year4(m[1]!), 0, 12);
  // 01/31/2025 is month first, as EDGAR writes it, unless the first number cannot be a month
  if ((m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})$/))) return +m[1]! > 12 ? date(+m[3]!, +m[2]! - 1, +m[1]!) : date(+m[3]!, +m[1]! - 1, +m[2]!);

  const yr = "(?:\\s*[-\\/, ]?\\s*(?:of\\s+)?(?:fy|cy|fiscal(?: year)?|calendar(?: year)?)?\\s*'?((?:19|20)?\\d{2}))?";
  const y = (v: string | undefined): number | undefined => (v ? year4(v) : yearHint);
  if ((m = s.match(new RegExp(`^(?:q([1-4])|([1-4])q)${yr}$`))) && y(m[3])) return months(y(m[3])!, (+(m[1] ?? m[2])! - 1) * 3, 3);
  if ((m = s.match(/^(?:fy|cy)?\s*((?:19|20)\d{2})\s*[-\/ ]?\s*(?:q([1-4])|([1-4])q)$/))) return months(+m[1]!, (+(m[2] ?? m[3])! - 1) * 3, 3);
  if ((m = s.match(new RegExp(`^(?:h([12])|([12])h)${yr}$`))) && y(m[3])) return months(y(m[3])!, (+(m[1] ?? m[2])! - 1) * 6, 6);
  if ((m = s.match(/^((?:19|20)\d{2})\s*[-\/ ]?\s*(?:h([12])|([12])h)$/))) return months(+m[1]!, (+(m[2] ?? m[3])! - 1) * 6, 6);
  if ((m = s.match(new RegExp(`^(first|1st|second|2nd|third|3rd|fourth|4th|final|last)\\s+(?:(?:fiscal|calendar)\\s+)?(quarter|half)${yr}$`))) && y(m[3])) {
    const n = ORDINAL[m[1]!]!;
    return m[2] === "quarter" ? months(y(m[3])!, (n - 1) * 3, 3) : months(y(m[3])!, n === 1 ? 0 : 6, 6);
  }
  if ((m = s.match(/^(early|mid|late)[- ]((?:19|20)\d{2})$/))) return months(+m[2]!, { early: 0, mid: 4, late: 8 }[m[1]!]!, 4);
  if ((m = s.match(new RegExp(`^(${MON})\\.?\\s+(\\d{1,2})(?:,?\\s+((?:19|20)\\d{2}))?$`))) && y(m[3])) return date(y(m[3])!, mon(m[1]!), +m[2]!);
  if ((m = s.match(new RegExp(`^(\\d{1,2})[-\\s]+(?:of\\s+)?(${MON})\\.?(?:,?[-\\s]+((?:19|20)\\d{2}))?$`))) && y(m[3])) return date(y(m[3])!, mon(m[2]!), +m[1]!);
  if ((m = s.match(new RegExp(`^(${MON})\\.?(?:,?[-\\s]+(?:of\\s+)?((?:19|20)\\d{2}))?$`))) && y(m[2])) return months(y(m[2])!, mon(m[1]!), 1);
  if (/^(?:today|now|present|the present|date|to date|current date)$/.test(s)) return { from: today, to: today };
  if (s === "yesterday") return { from: today - DAY, to: today - DAY };
  return null;
}

const yearIn = (s: string): number | undefined => {
  const m = s.match(/(?<!\d)((?:19|20)\d{2})(?!\d)/);
  return m ? +m[1]! : undefined;
};

/** Two date expressions, each lending the other a missing year. */
function pair(left: string, right: string, today: number): Span | null {
  const ly = yearIn(left);
  const ry = yearIn(right);
  const thisYear = new Date(today).getUTCFullYear();
  const b = span(right, today, ry ?? ly ?? thisYear);
  let a = span(left, today, ly ?? ry ?? thisYear);
  if (!a || !b) return null;
  // "November to February 2025" began the year before
  if (ly == null && ry != null && a.from > b.to) a = span(left, today, ry - 1);
  return a && { from: a.from, to: b.to };
}

const ISOLATE = new RegExp(
  [
    "\\d{4}[-\\/.]\\d{1,2}[-\\/.]\\d{1,2}",
    "\\d{1,2}[-\\/.]\\d{1,2}[-\\/.]\\d{4}",
    `(?:${MON})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+(?:19|20)\\d{2}`,
    `\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${MON})\\.?,?\\s+(?:19|20)\\d{2}`,
    "(?:q[1-4]|[1-4]q|h[12]|[12]h)\\s*[-\\/ ]?\\s*(?:fy\\s*)?(?:19|20)\\d{2}",
    "(?:19|20)\\d{2}\\s*[-\\/ ]?\\s*(?:q[1-4]|h[12])",
    "(?:first|second|third|fourth)\\s+(?:quarter|half)\\s+(?:of\\s+)?(?:19|20)\\d{2}",
    `(?:${MON})\\.?\\s+(?:19|20)\\d{2}`,
    "(?:19|20)\\d{2}-\\d{2}",
    "(?:19|20)\\d{2}",
  ].map((p) => `(?<![\\w])${p}(?![\\w])`).join("|"),
  "g",
);

/** Natural-language period -> inclusive date window, relative to `nowMs` (UTC). Text with no readable date is refused. */
export function parsePeriod(raw: string, nowMs: number): Period {
  const now = new Date(nowMs);
  const y = now.getUTCFullYear();
  const mo = now.getUTCMonth();
  const today = utc(y, mo, now.getUTCDate());
  const label = raw.trim() || "latest";

  let s = raw.toLowerCase().replace(/[“”"?!;]/g, "").replace(/[‐‑‒−]/g, "-").replace(/\s+/g, " ").trim();
  const f = s.match(FORMS);
  const form = f?.[1]?.toUpperCase().replace(/^(10|8|20|40|6|11)(?=[KQF])/, "$1-");
  if (f) s = s.replace(f[0], " ");
  s = s
    .replace(/\((\d+)\)/g, " ") // "twelve (12) months"
    .replace(/[()\[\]]/g, " ")
    .replace(/\b(?:sec\s+)?(?:filings?|reports?|submissions?)\s+(?:made|filed|submitted|published)\b/g, " filings ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,:.-]+|[\s,:.]+$/g, "")
    .trim();
  const counted = s.match(new RegExp(`^(?:the\\s+)?(?:last|latest|past|most recent|newest)\\s+(${NUM})\\s*(?:sec\\s+)?${f ? "(?:filings?|reports?|submissions?)?" : "(?:filings|reports|submissions)"}$`));
  if (!counted) s = s.replace(/\b(?:sec\s+)?(?:filings?|reports?|submissions?|filed)\b/g, " ").replace(/\s+/g, " ").replace(/^[\s,:-]+|[\s,:-]+$/g, "").trim();
  s = s.replace(/^(?:(?:in|during|over|within|for|covering|the|period|date range|window|time|from the)\b:?\s*)+(?=\S)/, "").trim();

  const out = (from: number, to: number, more: Partial<Period> = {}): Period => {
    const end = Math.min(to, today);
    if (from > to) throw new HttpError(400, "period_reversed", { period: raw });
    if (from > end) throw new HttpError(400, "period_in_future", { period: raw });
    return { start: day(from), end: day(end), label, latest: false, ...(form ? { form } : {}), ...more };
  };
  const EPOCH = utc(1993, 0, 1);
  let m: RegExpMatchArray | null;

  if (counted) {
    const n = num(counted[1]);
    if (n > 0) return out(EPOCH, today, { take: n });
  }
  if (!s || /^(?:the\s+)?(?:latest|most recent|newest|last|recent|current|most recently|latest available|most recent available)$/.test(s)) return out(EPOCH, today, { latest: !!s || !!form });
  if (/^(?:any|all|all time|ever|any time|anytime|to date|full history|entire history|since inception|inception to date)$/.test(s)) return out(EPOCH, today);

  if (/^(?:this|current) week$/.test(s)) return out(today - ((now.getUTCDay() + 6) % 7) * DAY, today);
  if (/^(?:this|current) (?:fiscal |calendar )?year$|^(?:year[- ]to[- ]date|ytd)$/.test(s)) return out(utc(y, 0, 1), today);
  if (/^(?:this|current) month$|^(?:month[- ]to[- ]date|mtd)$/.test(s)) return out(utc(y, mo, 1), today);
  if (/^(?:this|current) quarter$|^(?:quarter[- ]to[- ]date|qtd)$/.test(s)) return out(utc(y, Math.floor(mo / 3) * 3, 1), today);

  // rolling windows: last 12 months, past 90 days, 6m, trailing twelve months
  if (/^(?:ttm|ltm|l12m|t12m)$/.test(s)) s = "last 12 months";
  if ((m = s.match(/^(\d+)\s?(d|w|m|q|y|yr|yrs|mo|mos)$/))) s = `last ${m[1]} ${{ d: "day", w: "week", m: "month", q: "quarter", y: "year" }[m[2]![0]!]}s`;
  s = s.replace(new RegExp(`^(?:the\\s+)?(${NUM})\\s+(?:most recent|latest|last|past|previous)\\s+`), "last $1 ");
  if ((m = s.match(new RegExp(`^(?:the\\s+)?(?:last|past|previous|prior|trailing|recent|most recent|latest|preceding)?\\s*(${NUM})?[\\s-]*(hour|day|business day|trading day|week|month|quarter|year)s?(?:\\s+(?:to date|ending today|up to (?:now|today)|until (?:now|today)))?$`)))) {
    const n = num(m[1]);
    const unit = m[2]!;
    if (n > 0 && n <= 400) {
      if (unit === "hour") return out(today - Math.ceil(n / 24) * DAY, today);
      if (unit.endsWith(" day")) return out(today - Math.ceil((n * 7) / 5) * DAY, today);
      return out(shift(today, unit, -n) + DAY, today);
    }
  }
  if (/^(?:last|previous|prior|most recent|latest) (?:calendar|fiscal|full|financial) year$/.test(s)) return out(utc(y - 1, 0, 1), utc(y - 1, 11, 31));
  if (/^(?:last|previous|prior|most recent|latest) (?:calendar|fiscal|full) quarter$/.test(s)) {
    const q = Math.floor(mo / 3) * 3 - 3;
    return out(utc(y, q, 1), utc(y, q + 3, 0));
  }
  if ((m = s.match(/^(?:last|previous) (year|month) to date$/))) return out(m[1] === "year" ? utc(y - 1, 0, 1) : utc(y, mo - 1, 1), today);

  // "fiscal year ended 1 February 2025", "quarter ending June 30, 2025", "six months to 30 June 2025"
  if ((m = s.match(/^(?:the\s+)?week (?:of|commencing|beginning|starting)\s+(.+)$/))) {
    const a = span(m[1]!, today, y);
    if (a) return out(a.from, a.from + 6 * DAY);
  }
  if ((m = s.match(new RegExp(`^(?:the\\s+)?(?:(${NUM})[\\s-]+)?(?:(?:fiscal|financial|calendar|full)\\s+)?(year|quarter|month|week|day)s?\\s*[- ]?\\s*(ended|ending|end|to|up to|until|through|before|prior to|preceding|leading up to)\\s*(?:on\\s+)?(.+)$`)))) {
    const e = span(m[4]!, today);
    const n = num(m[1]);
    if (e && n > 0 && n <= 400) {
      const to = /before|prior|preceding/.test(m[3]!) ? e.from - DAY : e.to;
      const fiscal = /^end/.test(m[3]!) && /^(?:year|quarter)$/.test(m[2]!) ? { fiscalEnd: day(e.to) } : {};
      return out(shift(to, m[2]!, -n) + DAY, to, fiscal);
    }
  }

  if ((m = s.match(/^(?:since|from|after|starting|starting from|beginning|as from|on or after)\s+(.+?)(?:\s+onwards?)?$/)) || (m = s.match(/^(.+?)\s+(?:onwards?|and later|or later)$/))) {
    const a = span(m[1]!, today, y);
    if (a) return out(/^after\b/.test(s) ? a.to + DAY : a.from, today);
  }
  if ((m = s.match(/^(?:before|until|up to|through|prior to|by|on or before|no later than|as of|as at)\s+(.+)$/))) {
    const b = span(m[1]!, today, y);
    if (b) return out(EPOCH, /^(?:before|prior to)\b/.test(s) ? b.from - DAY : b.to);
  }

  const one = span(s, today);
  if (one) return out(one.from, one.to);

  // "May 1-15, 2025" and "1-15 May 2025": one month, two days
  const D2 = "(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:-|–|—|to|through)\\s*(\\d{1,2})(?:st|nd|rd|th)?";
  const md = s.match(new RegExp(`^(?:from\\s+)?(${MON})\\.?\\s+${D2}(?:,?\\s+(\\d{4}))?$`));
  const dm = s.match(new RegExp(`^(?:from\\s+)?${D2}\\s+(${MON})\\.?(?:,?\\s+(\\d{4}))?$`));
  if (md || dm) {
    const [mm, d1, d2, yy] = md ? [md[1]!, md[2]!, md[3]!, md[4]] : [dm![3]!, dm![1]!, dm![2]!, dm![4]];
    const a = date(yy ? +yy : y, mon(mm), +d1);
    const b = date(yy ? +yy : y, mon(mm), +d2);
    if (a && b) return out(a.from, b.to);
  }

  // ranges: try every separator, so "2025-01-01 - 2025-06-30", "Jan-Mar 2025" and "2023-2024" all split in the right place
  const body = s.replace(/^(?:from|between|since)\s+/, "");
  for (const sep of [/\s+(?:to|until|till|through|thru|up to|and)\s+/g, /\s*(?:–|—|\.\.+|→|->)\s*/g, /\s+-\s+/g, /\s*\/\s*/g, /-/g]) {
    for (const h of body.matchAll(sep)) {
      const w = pair(body.slice(0, h.index), body.slice(h.index + h[0].length).replace(/\s*\binclusive\b/, ""), today);
      if (w) return out(w.from, w.to);
    }
  }

  // anything else that still names one or two dates
  const found = [...s.matchAll(ISOLATE)].map((h) => span(h[0], today)).filter((x): x is Span => !!x);
  if (found.length === 1) return out(found[0]!.from, found[0]!.to);
  if (found.length > 1) return out(Math.min(...found.map((x) => x.from)), Math.max(...found.map((x) => x.to)));

  throw new HttpError(400, "unknown_period", {
    period: raw,
    examples: ["last 12 months", "last 30 days", "2025", "Q3 2025", "2025-06", "2025-01-01 to 2025-06-30", "since 2024-01-01", "latest", "latest 10-Q", "fiscal year ended 1 February 2025"],
  });
}
