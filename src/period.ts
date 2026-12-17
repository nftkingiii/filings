import { day, HttpError } from "./core.ts";

export interface Period {
  start: string; // inclusive, YYYY-MM-DD
  end: string; // inclusive, YYYY-MM-DD
  label: string;
  latest: boolean; // "latest" / "most recent": only the newest matching filing counts
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WORD_NUM: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, eighteen: 18, twenty: 20, thirty: 30 };

const utc = (y: number, m: number, d: number): number => Date.UTC(y, m, d);
const lastDay = (y: number, m: number): number => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** One date expression -> its first and last day. */
function span(expr: string, today: number): { from: number; to: number } | null {
  const s = expr.trim().toLowerCase().replace(/^(fy|fiscal year|fiscal|calendar year|cy|year)\s*/, "");
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/))) {
    const t = utc(+m[1]!, +m[2]! - 1, +m[3]!);
    return { from: t, to: t };
  }
  if ((m = s.match(/^(\d{4})-(\d{2})$/))) return { from: utc(+m[1]!, +m[2]! - 1, 1), to: utc(+m[1]!, +m[2]! - 1, lastDay(+m[1]!, +m[2]! - 1)) };
  if ((m = s.match(/^(\d{4})$/))) return { from: utc(+m[1]!, 0, 1), to: utc(+m[1]!, 11, 31) };
  const qa = s.match(/^q([1-4])\s*[-\/ ]?\s*(\d{4})$/);
  const qb = s.match(/^(\d{4})\s*[-\/ ]?\s*q([1-4])$/);
  if (qa || qb) {
    const q = qa ? +qa[1]! : +qb![2]!;
    const y = qa ? +qa[2]! : +qb![1]!;
    return { from: utc(y, (q - 1) * 3, 1), to: utc(y, q * 3 - 1, lastDay(y, q * 3 - 1)) };
  }
  if ((m = s.match(/^([a-z]+)\.?\s+(\d{4})$/))) {
    const mi = MONTHS.indexOf(m[1]!.slice(0, 3));
    if (mi >= 0) return { from: utc(+m[2]!, mi, 1), to: utc(+m[2]!, mi, lastDay(+m[2]!, mi)) };
  }
  if ((m = s.match(/^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/))) {
    const mi = MONTHS.indexOf(m[1]!.slice(0, 3));
    if (mi >= 0) {
      const t = utc(+m[3]!, mi, +m[2]!);
      return { from: t, to: t };
    }
  }
  if (s === "today") return { from: today, to: today };
  if (s === "yesterday") return { from: today - 86_400_000, to: today - 86_400_000 };
  return null;
}

/** Natural-language period -> inclusive date window, relative to `nowMs` (UTC). Unknown wording is refused. */
export function parsePeriod(raw: string, nowMs: number): Period {
  const now = new Date(nowMs);
  const today = utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const y = now.getUTCFullYear();
  const s = raw.trim().toLowerCase().replace(/^(in|during|over|within|for)\s+(the\s+)?/, "").replace(/\s+/g, " ");
  const out = (from: number, to: number, latest = false): Period => {
    const end = Math.min(to, today);
    if (from > end) throw new HttpError(400, "period_in_future", { period: raw });
    return { start: day(from), end: day(end), label: raw.trim() || "latest", latest };
  };

  if (!s || /^(latest|most recent|newest|last filing|recent|any|all|all time|ever)$/.test(s)) return out(utc(1993, 0, 1), today, /^(latest|most recent|newest|last filing|recent)$/.test(s));

  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(?:the\s+)?(?:last|past|previous|prior|trailing|recent)\s+(\d+|[a-z]+)?\s*(day|week|month|quarter|year)s?$/))) {
    const n = m[1] == null ? 1 : /^\d+$/.test(m[1]) ? +m[1] : WORD_NUM[m[1]];
    if (n == null || n <= 0 || n > 400) throw new HttpError(400, "unknown_period", { period: raw });
    const d = new Date(today);
    const unit = m[2]!;
    if (unit === "day") d.setUTCDate(d.getUTCDate() - n);
    if (unit === "week") d.setUTCDate(d.getUTCDate() - 7 * n);
    if (unit === "month") d.setUTCMonth(d.getUTCMonth() - n);
    if (unit === "quarter") d.setUTCMonth(d.getUTCMonth() - 3 * n);
    if (unit === "year") d.setUTCFullYear(d.getUTCFullYear() - n);
    return out(d.getTime() + 86_400_000, today);
  }
  if (/^(this year|year to date|ytd|current year)$/.test(s)) return out(utc(y, 0, 1), today);
  if (/^(this month|current month|month to date|mtd)$/.test(s)) return out(utc(y, now.getUTCMonth(), 1), today);
  if (/^(this quarter|current quarter|quarter to date|qtd)$/.test(s)) return out(utc(y, Math.floor(now.getUTCMonth() / 3) * 3, 1), today);
  if (/^(previous|prior) calendar year$/.test(s)) return out(utc(y - 1, 0, 1), utc(y - 1, 11, 31));

  if ((m = s.match(/^since\s+(.+)$/))) {
    const a = span(m[1]!, today);
    if (a) return out(a.from, today);
  }
  if ((m = s.match(/^(?:from\s+|between\s+)?(.+?)\s*(?:\bto\b|\buntil\b|\bthrough\b|\band\b|–|—|\.\.|\s-\s)\s*(.+)$/))) {
    const a = span(m[1]!, today);
    const b = span(m[2]!, today);
    if (a && b) {
      if (a.from > b.to) throw new HttpError(400, "period_reversed", { period: raw });
      return out(a.from, b.to);
    }
  }
  const one = span(s, today);
  if (one) return out(one.from, one.to);
  throw new HttpError(400, "unknown_period", {
    period: raw,
    examples: ["last 12 months", "last 30 days", "2025", "Q3 2025", "2025-06", "2025-01-01 to 2025-06-30", "since 2024-01-01", "latest"],
  });
}
