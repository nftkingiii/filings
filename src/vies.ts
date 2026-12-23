import { fetchJson, TtlCache, type Ctx } from "./core.ts";

// European Commission VIES (VAT Information Exchange System), public REST endpoint, no key:
//   POST https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number  {countryCode, vatNumber}
// The Commission publishes it for anyone to check a VAT number; no credentials or licence are required to call it.
// UK numbers are not covered: HMRC's "Check a UK VAT number" API needs a registered application and an OAuth token.
const URL_ = "https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number";

export const VIES_COUNTRIES = new Set(["AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "EL", "ES", "FI", "FR", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK", "XI"]);

/** ISO country (GLEIF) to the VAT prefix: Greece is EL in VAT numbers. */
export const vatPrefixOfCountry = (iso: string): string | null => {
  const c = iso === "GR" ? "EL" : iso;
  return VIES_COUNTRIES.has(c) ? c : null;
};

/** "DE 143.454.214" -> { country: "DE", number: "143454214" }; a bare number has no country. */
export function splitVat(raw: string): { country: string | null; number: string } {
  const c = raw.toUpperCase().replace(/[\s.\-_/]/g, "");
  const m = /^([A-Z]{2})(.+)$/.exec(c);
  if (m && (VIES_COUNTRIES.has(m[1]!) || m[1] === "GB")) return { country: m[1]!, number: m[2]! };
  return { country: null, number: c };
}

export type ViesResult =
  | { status: "valid"; name: string | null; address: string | null }
  | { status: "invalid"; why: string }
  | { status: "unavailable"; why: string };

export function createVies(ctx: Ctx) {
  const cache = new TtlCache<ViesResult>(3600_000, ctx.now, 500);
  return async function vies(country: string, number: string): Promise<ViesResult> {
    const key = `${country}${number}`;
    const hit = cache.get(key);
    if (hit) return hit;
    let r: ViesResult = { status: "unavailable", why: "the European Commission VIES service did not answer" };
    for (let i = 0; i < 2; i++) {
      const res = await fetchJson(ctx, URL_, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ countryCode: country, vatNumber: number }) }).catch(() => ({ status: 0, json: null as any }));
      const j = res.json;
      const err = String(j?.userError ?? j?.errorWrappers?.[0]?.error ?? "");
      if (res.status === 200 && typeof j?.valid === "boolean" && (!err || err === "VALID" || err === "INVALID")) {
        const clean = (v: unknown): string | null => (typeof v === "string" && v.trim() && !/^-+$/.test(v.trim()) ? v.trim().replace(/\s*\n\s*/g, ", ") : null);
        r = j.valid ? { status: "valid", name: clean(j.name), address: clean(j.address) } : { status: "invalid", why: `VIES, the European Commission's VAT register, has no active VAT registration ${country}${number}` };
        break;
      }
      if (err === "INVALID_INPUT") {
        r = { status: "invalid", why: `${country}${number} is not a well-formed ${country} VAT number (VIES rejected its format)` };
        break;
      }
      r = { status: "unavailable", why: err ? `VIES could not check it (${err.toLowerCase().replace(/_/g, " ")}; the member state's register may be down)` : "the European Commission VIES service did not answer" };
      if (i === 0) await ctx.sleep(1000);
    }
    if (r.status !== "unavailable") cache.set(key, r);
    return r;
  };
}
export type ViesFn = ReturnType<typeof createVies>;
