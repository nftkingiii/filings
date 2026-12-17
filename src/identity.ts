import { coreName, HttpError, normName, type Ctx } from "./core.ts";
import type { Edgar } from "./edgar.ts";
import { US_STATE_CODES, type createRegistry } from "./registry.ts";

type Registry = ReturnType<typeof createRegistry>;
type Body = Record<string, unknown>;

export interface EdgarSide {
  cik: number;
  name: string;
  tickers: string[];
  exchanges: string[];
  ein: string | null;
  sic: string | null;
  sic_description: string | null;
  state_of_incorporation: string | null;
  business_address: string | null;
  website: string | null;
  entity_type: string | null;
  matched_by: string;
}

export interface Profile {
  edgar: EdgarSide | null;
  gleif: Body | null;
  /** why GLEIF is absent, when it is */
  gleif_note: string | null;
}

const tidy = (s: unknown): string | null => {
  const t = typeof s === "string" ? s.trim() : "";
  return t ? t : null;
};

function edgarAddress(a: any): string | null {
  if (!a) return null;
  const st = tidy(a.stateOrCountry);
  const us = st != null && US_STATE_CODES.has(st);
  const parts = [a.street1, a.street2, a.city, st, a.zipCode, us ? "US" : null].map(tidy).filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

/** "ticker AAPL", "AAPL", "Apple" -> one SEC registrant joined to its GLEIF record; each side is only used when it pins to one entity. */
export function createIdentity(ctx: Ctx, edgar: Edgar, registry: Registry) {
  async function edgarSide(input: string): Promise<EdgarSide | null> {
    let issuer;
    try {
      issuer = await edgar.resolve(input);
    } catch (e) {
      // not an SEC registrant (or a bare name that is no ticker): the caller may still find it in GLEIF
      if (e instanceof HttpError && (e.code === "unknown_company" || e.code === "unknown_ticker")) return null;
      throw e;
    }
    const sub = await edgar.submissions(issuer.cik);
    if (!sub) return null;
    const ein = tidy(sub.ein);
    return {
      cik: issuer.cik,
      name: tidy(sub.name) ?? issuer.name,
      tickers: (sub.tickers?.length ? sub.tickers : issuer.tickers) as string[],
      exchanges: (sub.exchanges ?? []) as string[],
      ein: ein && /^\d{9}$/.test(ein) ? ein : null,
      sic: tidy(sub.sic),
      sic_description: tidy(sub.sicDescription),
      state_of_incorporation: tidy(sub.stateOfIncorporation),
      business_address: edgarAddress(sub.addresses?.business),
      website: tidy(sub.website),
      entity_type: tidy(sub.entityType),
      matched_by: issuer.matched_by,
    };
  }

  async function gleifSide(name: string, jurisdiction: string): Promise<{ rec: Body | null; note: string | null }> {
    // SEC names are short forms ("MICROSOFT CORP"); GLEIF matches on the registered spelling ("MICROSOFT CORPORATION"),
    // so the bare name is tried too. The registry then accepts only one entity whose name equals the query ignoring legal form.
    // The SEC state of incorporation is a hint only: a record registered elsewhere is still found by name alone.
    const core = coreName(name);
    const tries: [string, string][] = [[name, jurisdiction], [name, ""], [core, jurisdiction], [core, ""]];
    const seen = new Set<string>();
    let last: HttpError | null = null;
    for (const [n, j] of tries) {
      if (!n || seen.has(`${n}|${j}`)) continue;
      seen.add(`${n}|${j}`);
      try {
        return { rec: await registry(n, j), note: null };
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        last = err;
        if (err.code !== "company_not_found" && err.code !== "no_exact_match") break;
      }
    }
    const e = last!;
    if (e.code === "company_not_found" || e.code === "no_exact_match") return { rec: null, note: "GLEIF holds no entity with this exact legal name" };
    if (e.code === "ambiguous_company") return { rec: null, note: "GLEIF lists several entities with this legal name, so none is used" };
    if (e.code === "gleif_unavailable" || e.code === "gleif_rate_limited" || e.code === "source_unreachable") throw e;
    return { rec: null, note: `GLEIF gave no usable record (${e.code})` };
  }

  return async function profile(raw: string): Promise<Profile> {
    const input = raw.trim();
    if (!input) throw new HttpError(400, "missing_company");
    if (/^(https?:\/\/)?(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(\/.*)?$/i.test(input) && !/\s/.test(input)) {
      throw new HttpError(422, "domain_not_supported", {
        company: input,
        note: "SEC EDGAR and GLEIF are indexed by name, ticker, CIK or LEI, not by web domain; give the company name instead.",
      });
    }
    const e = await edgarSide(input);
    let g: { rec: Body | null; note: string | null };
    if (e) {
      const st = e.state_of_incorporation;
      g = await gleifSide(e.name, st && US_STATE_CODES.has(st) ? `US-${st}` : "");
    } else {
      g = await gleifSide(input, "");
      if (!g.rec) {
        throw new HttpError(404, "company_not_found", { company: input, note: `Not an SEC registrant, and ${g.note ?? "GLEIF has no record"}.` });
      }
    }
    if (g.rec && e && normName(String(g.rec.legal_name)) !== normName(e.name) && coreName(String(g.rec.legal_name)) !== coreName(e.name)) {
      // two different names: never merge two possibly different companies
      return { edgar: e, gleif: null, gleif_note: "the GLEIF record's name does not match the SEC registrant" };
    }
    return { edgar: e, gleif: g.rec, gleif_note: g.rec ? null : g.note };
  };
}

export type IdentityFn = ReturnType<typeof createIdentity>;
