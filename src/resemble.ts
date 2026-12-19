import { coreName } from "./core.ts";

const EQUITY_NOISE = /\b(stock|stocks|shares?|equity)\b/gi;
const ALIASES: Record<string, string> = { google: "alphabet", facebook: "metaplatforms" };
const squash = (s: string): string => coreName(s.replace(EQUITY_NOISE, " ")).replace(/ /g, "");

/**
 * Does the name a caller wrote beside a ticker plausibly name this registrant? Equal or a prefix (4+ letters) of the
 * SEC title or a former name, the ticker itself ("IBM (IBM)"), or the title's initials. An empty name contradicts nothing.
 */
export function resembles(name: string, titles: string[], symbol: string): boolean {
  let n = squash(name);
  if (!n) return true;
  n = ALIASES[n] ?? n;
  if (n === symbol.toLowerCase().replace(/[^a-z0-9]/g, "")) return true;
  return titles.some((title) => {
    const t = squash(title);
    if (!t) return false;
    if (n === t || (Math.min(n.length, t.length) >= 4 && (t.startsWith(n) || n.startsWith(t)))) return true;
    const initials = coreName(title).split(" ").map((w) => w[0]).join("");
    return n.length >= 3 && initials === n;
  });
}

const SIGNAL = /\b(token|coin|network|protocol|chain|crypto|cryptocurrency)\b|[a-z](coin|chain)\b/i;
/** Words that say the asker means a crypto asset rather than a listed company. */
export const cryptoSignal = (name: string): boolean => SIGNAL.test(name);
